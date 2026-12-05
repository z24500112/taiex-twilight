package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// The tape retains repeated trades. Aggregate only after choosing the venue and
// converting lots to shares. Unclassified volume must survive reconciliation.
func (s *Server) pineTape(w http.ResponseWriter, r *http.Request) {
	exchange, ticker, ok := strings.Cut(r.PathValue("symbol"), ":")
	q := r.URL.Query()
	from, errFrom := time.Parse(time.DateOnly, q.Get("from"))
	to, errTo := time.Parse(time.DateOnly, q.Get("to"))
	group := q.Get("group")
	if !ok || (exchange != "TWSE" && exchange != "TPEX") || ticker == "" ||
		errFrom != nil || errTo != nil || to.Before(from) ||
		(group != "dates" && group != "day" && group != "minute" && group != "seconds" && group != "ticks" && group != "levels" && group != "prints") ||
		(group != "dates" && to.Sub(from) > 31*24*time.Hour) {
		fail(w, 400, "逐筆成交的商品、日期或彙整方式有誤")
		return
	}
	const venues = `WITH days AS (
		SELECT DISTINCT date FROM dataset_records
		WHERE dataset='TaiwanStockPriceTick' AND symbol=$1 AND date BETWEEN $2 AND $3
	), venues AS (
		SELECT d.date,COALESCE(p.market,mp.market,i.market) AS market
		FROM days d JOIN instruments i ON i.symbol=$1
		LEFT JOIN prices p ON p.symbol=i.symbol AND p.date=d.date
		LEFT JOIN LATERAL (SELECT market FROM market_periods WHERE symbol=i.symbol AND from_date<=d.date
			AND (to_date IS NULL OR to_date>=d.date) ORDER BY from_date DESC LIMIT 1) mp ON true
	), eligible AS (
		SELECT * FROM venues WHERE ($4='TWSE' AND market='twse') OR ($4='TPEX' AND market IN ('tpex','emerging'))
	)`
	sql := venues + ` SELECT jsonb_build_object('date',date) FROM eligible ORDER BY date`
	args := []any{ticker, from.Format(time.DateOnly), to.Format(time.DateOnly), exchange}
	if group == "seconds" || group == "levels" {
		n, err := strconv.Atoi(q.Get("seconds"))
		if err != nil || !(n == 1 || n == 5 || n == 10 || n == 15 || n == 30 || n == 45) || !from.Equal(to) {
			fail(w, 400, "秒 K 須指定單日及有效秒數")
			return
		}
		args = append(args, n)
		sql = venues + pineTapeSessionsSQL + pineSecondBucketsSQL
		if group == "levels" {
			sql += pineSecondLevelsSQL
		} else {
			sql += pineSecondBarsSQL
		}
	} else if group == "ticks" {
		n, err := strconv.Atoi(q.Get("ticks"))
		if err != nil || !(n == 1 || n == 10 || n == 100 || n == 1000) || !from.Equal(to) {
			fail(w, 400, "逐筆 K 須指定單日及 1、10、100 或 1000 筆")
			return
		}
		args = append(args, n)
		sql = venues + pineTapeSessionsSQL + pineTickBarsSQL
	} else if group == "prints" {
		if !from.Equal(to) {
			fail(w, 400, "成交時間與價位須按單日查詢")
			return
		}
		sql = venues + pineTapeSessionsSQL + pinePrintLevelsSQL
	} else if group != "dates" {
		args = append(args, group)
		sql = venues + `, tape AS (
			SELECT e.date,
				CASE WHEN $5='day' THEN 540 ELSE substring(r.payload->>'Time',1,2)::int*60+substring(r.payload->>'Time',4,2)::int END AS minute,
				(r.payload->>'deal_price')::numeric AS price,
				(r.payload->>'volume')::numeric * CASE WHEN e.market='emerging' THEN 1 ELSE 1000 END AS qty,
				COALESCE(r.payload->>'TickType','0') AS side
			FROM eligible e JOIN dataset_records r ON r.date=e.date AND r.symbol=$1 AND r.dataset='TaiwanStockPriceTick'
			WHERE r.payload->>'Time' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
				AND r.payload->>'volume' ~ '^[0-9]+([.][0-9]+)?$'
				AND r.payload->>'deal_price' ~ '^[0-9]+([.][0-9]+)?$'
				AND ($5='minute' OR substring(r.payload->>'Time',1,8) BETWEEN '09:00:00' AND
					CASE WHEN e.market='emerging' THEN '15:00:00' ELSE '13:30:00' END)
		)
		SELECT jsonb_build_object('date',date,'minute',minute,'price',price,
			'buy',sum(CASE WHEN side='1' THEN qty ELSE 0 END),'sell',sum(CASE WHEN side='2' THEN qty ELSE 0 END),
			'unknown',sum(CASE WHEN side NOT IN ('1','2') THEN qty ELSE 0 END))
		FROM tape GROUP BY date,minute,price ORDER BY date,minute,price`
	}
	rows, err := s.S.JSON(r.Context(), sql, args...)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if group != "dates" {
		write(w, http.StatusOK, map[string]any{"items": rows})
		return
	}
	pending, err := s.queuePineTape(r, ticker, exchange, from, to)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, http.StatusOK, map[string]any{"items": rows, "pending": pending})
}

// pineTapeOnDemandDays caps the trading days one footprint request downloads.
const pineTapeOnDemandDays = 60

// queuePineTape downloads the FinMind tape of the most recent trading days in
// the range that have none, for a script's footprint, unless a download of
// this stock is already queued or running. Days that FinMind answered before,
// with or without trades, are not asked again. It returns the download in
// progress, or nil when every trading day has its tape.
func (s *Server) queuePineTape(r *http.Request, ticker, exchange string, from, to time.Time) (map[string]any, error) {
	ctx := r.Context()
	var missing []string
	err := s.S.DB.QueryRow(ctx, `SELECT COALESCE(array_agg(date::text ORDER BY date),'{}') FROM (
		SELECT p.date FROM prices p JOIN instruments i ON i.symbol=p.symbol
		WHERE p.symbol=$1 AND p.date BETWEEN greatest($2::date,'2018-12-07') AND $3 AND p.volume>0
			AND (($4='TWSE' AND COALESCE(NULLIF(p.market,''),i.market)='twse') OR
				($4='TPEX' AND COALESCE(NULLIF(p.market,''),i.market) IN ('tpex','emerging')))
			AND NOT EXISTS (SELECT 1 FROM dataset_records d WHERE d.dataset='TaiwanStockPriceTick' AND d.symbol=p.symbol AND d.date=p.date)
			AND NOT EXISTS (SELECT 1 FROM job_items t WHERE t.dataset='TaiwanStockPriceTick' AND t.symbol=p.symbol
				AND t.start_date=p.date AND t.state IN ('fetched','no_data','no_trades'))
		ORDER BY p.date DESC LIMIT $5) m`,
		ticker, from.Format(time.DateOnly), to.Format(time.DateOnly), exchange, pineTapeOnDemandDays).Scan(&missing)
	if err != nil || len(missing) == 0 {
		return nil, err
	}
	var job int64
	err = s.S.DB.QueryRow(ctx, `SELECT id FROM jobs WHERE kind='datasets' AND state IN ('queued','running','waiting')
		AND params->'datasets'='["TaiwanStockPriceTick"]'::jsonb AND params->'symbols' ? $1 ORDER BY id DESC LIMIT 1`, ticker).Scan(&job)
	if errors.Is(err, pgx.ErrNoRows) {
		params, _ := json.Marshal(map[string]any{"start": missing[0], "end": missing[len(missing)-1],
			"symbols": []string{ticker}, "datasets": []string{"TaiwanStockPriceTick"}, "purpose": "pine-footprint"})
		id := user(r).ID
		err = s.S.DB.QueryRow(ctx, `INSERT INTO jobs(kind,params,created_by,message) VALUES('datasets',$1,$2,'進階分析 Footprint 逐筆成交')
			RETURNING id`, params, &id).Scan(&job)
	}
	if err != nil {
		return nil, err
	}
	return map[string]any{"job": job, "days": len(missing), "from": missing[0], "to": missing[len(missing)-1]}, nil
}

// record_key is the numeric, per-instrument daily source array position written
// by saveExtended. Keep repeated trades and preserve their order at equal times.
const pineTapeSessionsSQL = `, trades AS (
	SELECT e.date, e.market, extract(epoch FROM (r.payload->>'Time')::time) AS sec,
		r.record_key::bigint AS seq, (r.payload->>'deal_price')::numeric AS price, COALESCE(r.payload->>'TickType','0') AS side,
		(r.payload->>'volume')::numeric * CASE WHEN e.market='emerging' THEN 1 ELSE 1000 END AS qty
	FROM eligible e JOIN dataset_records r ON r.date=e.date AND r.symbol=$1 AND r.dataset='TaiwanStockPriceTick'
	WHERE r.record_key ~ '^[0-9]+$' AND r.payload->>'Time' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]+)?$'
	AND r.payload->>'deal_price' ~ '^[0-9]+(\.[0-9]+)?$' AND r.payload->>'volume' ~ '^[0-9]+(\.[0-9]+)?$'
), sessions AS (
	SELECT *, CASE WHEN market<>'emerging' AND sec>=52200 THEN 'afterhours' ELSE 'regular' END AS session,
		CASE WHEN market<>'emerging' AND sec>=52200 THEN 52200 ELSE 32400 END AS anchor,
		CASE WHEN market='emerging' THEN 54000 WHEN sec>=52200 THEN 52260 ELSE 48600 END AS nominal_end
	FROM trades WHERE sec>=32400 AND
		((market='emerging' AND sec<=54000) OR (market<>'emerging' AND (sec<=48900 OR sec BETWEEN 52200 AND 52260)))
)`

const pineSecondBucketsSQL = `, bounds AS (
	SELECT *,greatest(nominal_end,max(sec) OVER (PARTITION BY date,session)) AS session_end FROM sessions
), buckets AS (
	SELECT *,anchor + floor((least(sec,session_end-0.000001)-anchor)/$5::int)*$5::int AS start_sec FROM bounds
)`

// Ordinals distinguish executions sharing a millisecond without changing
// their exchange timestamps. Restart the count at each new trading session.
const pineTickBarsSQL = `, ordered AS (
	SELECT *,row_number() OVER (PARTITION BY date,session ORDER BY sec,seq)-1 AS ordinal,
		greatest(nominal_end,max(sec) OVER (PARTITION BY date,session)) AS session_end
	FROM sessions
), candles AS (
	SELECT date, session, session_end, min(ordinal) AS first_trade, max(ordinal) AS last_trade,
		min(sec) AS first_sec, max(sec) AS last_sec, count(*) AS tick_count,
		(array_agg(price ORDER BY ordinal))[1] AS open,max(price) AS high,min(price) AS low,
		(array_agg(price ORDER BY ordinal DESC))[1] AS close,sum(qty) AS volume
	FROM ordered GROUP BY date,session,session_end,(ordinal / $5::int)
)
SELECT jsonb_build_object('date',date,'session',session,
	'openTime',extract(epoch FROM (date::timestamp AT TIME ZONE 'Asia/Taipei'))*1000+floor(first_sec*1000),
	'closeTime',extract(epoch FROM (date::timestamp AT TIME ZONE 'Asia/Taipei'))*1000+floor(last_sec*1000),
	'firstTrade',first_trade,'lastTrade',last_trade,'atSessionClose',first_sec=session_end,
	'open',open,'high',high,'low',low,'close',close,'volume',volume,
	'forming',tick_count<$5::int AND now() < (date::timestamp AT TIME ZONE 'Asia/Taipei') + session_end * interval '1 second',
	'missing',false,'gapBefore',false)
FROM candles ORDER BY date,first_sec,first_trade`

const pineSecondBarsSQL = `, candles AS (
	SELECT date,session,start_sec,least(start_sec+$5::int,session_end) AS end_sec,
		(array_agg(price ORDER BY sec,seq))[1] AS open, max(price) AS high, min(price) AS low,
		(array_agg(price ORDER BY sec DESC,seq DESC))[1] AS close,sum(qty) AS volume
	FROM buckets GROUP BY date,session,start_sec,session_end
)
SELECT jsonb_build_object('date',date,'session',session,
	'openTime',(extract(epoch FROM (date::timestamp AT TIME ZONE 'Asia/Taipei'))+start_sec)*1000,
	'closeTime',(extract(epoch FROM (date::timestamp AT TIME ZONE 'Asia/Taipei'))+end_sec)*1000,
	'open',open,'high',high,'low',low,'close',close,'volume',volume,
	'forming',false,'missing',false,'gapBefore',false)
FROM candles ORDER BY date,start_sec`

const pineVolumeBySide = `'buy',sum(CASE WHEN side='1' THEN qty ELSE 0 END),
	'sell',sum(CASE WHEN side='2' THEN qty ELSE 0 END),
	'unknown',sum(CASE WHEN side NOT IN ('1','2') THEN qty ELSE 0 END)`

// OHLCV and footprint levels must assign the closing-auction print to the
// same candle, including at the exact session boundary.
const pineSecondLevelsSQL = ` SELECT jsonb_build_object('date',date,
	'time',(extract(epoch FROM (date::timestamp AT TIME ZONE 'Asia/Taipei')) + start_sec)*1000,
	'price',price,` + pineVolumeBySide + `) FROM buckets
	GROUP BY date,start_sec,price ORDER BY date,start_sec,price`

// Vela indexes footprint bars by millisecond. Mark collisions before grouping
// by price, including collisions between prints at different prices.
const pinePrintLevelsSQL = `, ms AS (
	SELECT *,floor(sec*1000) AS stamp FROM sessions
), stamped AS (
	SELECT *,count(*) OVER (PARTITION BY date,stamp)>1 AS ambiguous FROM ms
)
SELECT jsonb_build_object('date',date,'time',extract(epoch FROM (date::timestamp AT TIME ZONE 'Asia/Taipei'))*1000+stamp,
	'ambiguous',ambiguous,'price',price,` + pineVolumeBySide + `) FROM stamped
	GROUP BY date,stamp,ambiguous,price ORDER BY date,stamp,price`
