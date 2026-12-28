package quality

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"time"
	"twstock/internal/store"
)

type Gap struct {
	Date   string `json:"date"`
	Price  bool   `json:"price"`
	Broker bool   `json:"broker"`
}
type Event struct {
	Symbol   string         `json:"symbol"`
	Kind     string         `json:"kind"`
	Start    *string        `json:"start_date"`
	Resume   *string        `json:"resume_date"`
	Observed string         `json:"observed_on"`
	Source   string         `json:"source"`
	Key      string         `json:"source_key"`
	URL      string         `json:"url"`
	Reason   string         `json:"reason"`
	Evidence map[string]any `json:"evidence"`
}
type Snapshot struct {
	Symbol         string   `json:"symbol"`
	Name           string   `json:"name"`
	Market         string   `json:"market"`
	Date           string   `json:"date"`
	From           string   `json:"window_from"`
	Days           int      `json:"window_days"`
	PriceDays      int      `json:"price_days"`
	BrokerDays     int      `json:"broker_days"`
	RawBrokerDays  int      `json:"raw_broker_days"`
	Price10        int      `json:"price10"`
	Broker10       int      `json:"broker10"`
	Expected10     *float64 `json:"expected10"`
	Expected20     *float64 `json:"expected20"`
	Main10         *float64 `json:"main10"`
	Main20         *float64 `json:"main20"`
	Listed         *string  `json:"listed_on"`
	Delisted       *string  `json:"delisted_on"`
	Gaps           []Gap    `json:"gaps"`
	ZeroDates      []string `json:"confirmed_no_trade_dates"`
	Events         []Event  `json:"events"`
	Revision       int64    `json:"revision"`
	SignalRevision int64    `json:"signal_revision"`
	Dirty          bool     `json:"dirty"`
	Category       string   `json:"category"`
	Reason         string   `json:"reason"`
	Resumed        bool     `json:"resumed"`
}

func same(a, b *float64) bool { return a != nil && b != nil && math.Abs(*a-*b) < 1e-9 }
func Classify(s *Snapshot) {
	s.Resumed = false
	s.Category, s.Reason = "unresolved", "資料不足，尚無可解釋全部缺口的交易事件證據"
	if s.Delisted != nil && *s.Delisted <= s.Date {
		s.Category, s.Reason = "terminated", "已終止交易；保留歷史，不列入當期可交易標的"
		return
	}
	if s.Days == 20 && s.PriceDays == 20 && s.BrokerDays == 20 && s.Expected20 != nil {
		s.Category, s.Reason = "pending_recalculation", "必要資料已齊，等待最新資料重算"
		if !s.Dirty && same(s.Main10, s.Expected10) && same(s.Main20, s.Expected20) {
			s.Category, s.Reason = "resolved", "計算窗口完整，主10／主20已按最新資料重算"
			if len(s.ZeroDates) > 0 {
				s.Reason = "原始股數、金額與筆數皆為零的日期已確認，主10／主20已重算"
			}
		}
		return
	}
	if len(s.Gaps) == 0 {
		s.Reason = "窗口成交量為零或計算期間不足"
		return
	}
	allNew, allStopped := s.Listed != nil, true
	for _, g := range s.Gaps {
		if s.Listed == nil || g.Date >= *s.Listed {
			allNew = false
		}
		covered := false
		for _, ev := range s.Events {
			if ev.Kind != "suspension" {
				continue
			}
			inRange := ev.Observed == g.Date
			if ev.Start != nil {
				inRange = *ev.Start <= g.Date && (ev.Resume != nil || g.Date <= max(*ev.Start, ev.Observed))
			}
			if ev.Resume != nil && g.Date >= *ev.Resume {
				inRange = false
			}
			if through, ok := ev.Evidence["stop_through"].(string); ok && g.Date > through {
				inRange = false
			}
			if dates, ok := ev.Evidence["verified_missing_dates"].([]any); ok {
				for _, d := range dates {
					if d == g.Date {
						inRange = true
					}
				}
			}
			if inRange {
				covered = true
				if ev.Resume != nil && *ev.Resume <= s.Date {
					s.Resumed = true
				}
			}
		}
		if !covered {
			allStopped = false
		}
	}
	if allNew {
		s.Category, s.Reason = "new_listing", "官方掛牌日期之前無行情，尚未累積滿20個市場交易日"
		return
	}
	if allStopped {
		s.Category, s.Reason = "suspended", "計算窗口含官方確認的停止交易日期"
		if s.Resumed {
			s.Reason = "已復牌，近20日計算窗口仍含停牌日"
		}
	}
}

// The last twenty priced dates are stepped through one by one, and the symbols
// are given to the broker days as well: a batch of four stocks read every price
// and every day without trades of the whole market for each date.
const snapshotSQL = `WITH RECURSIVE priced(date,n) AS (
 (SELECT date,1 FROM prices WHERE date<=$1 ORDER BY date DESC LIMIT 1)
 UNION ALL SELECT (SELECT p.date FROM prices p WHERE p.date<priced.date ORDER BY p.date DESC LIMIT 1),n+1 FROM priced WHERE n<20 AND date IS NOT NULL
), dates AS (
 SELECT date,row_number() OVER(ORDER BY date DESC) n FROM (SELECT date FROM calendar WHERE is_open AND date<=$1
 UNION SELECT date FROM priced WHERE date IS NOT NULL) d ORDER BY date DESC LIMIT 20
), counts AS (
 SELECT i.symbol,i.name,i.market,i.listed_on,i.delisted_on,$1::date AS date,min(d.date) AS window_from,count(*) window_days,
 count(p.date) price_days,count(b.date) broker_days,count(raw.date) raw_broker_days,
 count(p.date) FILTER(WHERE n<=10) price10,count(b.date) FILTER(WHERE n<=10) broker10,
 sum(b.top_buy-b.top_sell)/nullif(sum(p.volume),0)::numeric expected20,
 sum(b.top_buy-b.top_sell) FILTER(WHERE n<=10)/nullif(sum(p.volume) FILTER(WHERE n<=10),0)::numeric expected10,
 COALESCE(jsonb_agg(jsonb_build_object('date',d.date,'price',p.date IS NULL,'broker',b.date IS NULL) ORDER BY d.date) FILTER(WHERE p.date IS NULL OR b.date IS NULL),'[]') gaps,
 COALESCE(jsonb_agg(d.date ORDER BY d.date) FILTER(WHERE b.confirmed_no_trades),'[]') confirmed_no_trade_dates,
 greatest(COALESCE(max(p.revision),0),COALESCE(max(b.revision),0)) revision
 FROM instruments i CROSS JOIN dates d LEFT JOIN prices p ON p.symbol=i.symbol AND p.date=d.date
 LEFT JOIN effective_broker_daily b ON b.symbol=i.symbol AND b.date=d.date AND (cardinality($2::text[])=0 OR b.symbol=ANY($2))
 LEFT JOIN broker_daily raw ON raw.symbol=i.symbol AND raw.date=d.date
 WHERE i.kind='stock' AND (cardinality($2::text[])=0 OR i.symbol=ANY($2))
 GROUP BY i.symbol,i.name,i.market,i.listed_on,i.delisted_on
)
SELECT to_jsonb(c)||jsonb_build_object('main10',s.metrics->'m10','main20',s.metrics->'m20','signal_revision',COALESCE(s.revision,0),
 'dirty',EXISTS(SELECT 1 FROM analysis_refresh a WHERE a.symbol=c.symbol AND a.from_date<=$1) OR EXISTS(
 SELECT 1 FROM job_items ji JOIN jobs j ON j.id=ji.job_id WHERE j.kind='recalculate' AND j.state IN ('queued','running','waiting','paused') AND ji.symbol=c.symbol AND ji.start_date<=$1 AND ji.state IN ('pending','running')),
 'events',COALESCE((SELECT jsonb_agg(to_jsonb(ev) ORDER BY start_date) FROM instrument_events ev WHERE ev.symbol=c.symbol),'[]'))
 FROM counts c LEFT JOIN LATERAL(SELECT metrics,revision FROM signals WHERE symbol=c.symbol AND date=$1 AND profile='finmind'
 AND rule_id=(SELECT max(id) FROM rules) ORDER BY revision DESC LIMIT 1)s ON true`

func Latest(ctx context.Context, s *store.Store) (string, error) {
	var d string
	err := s.DB.QueryRow(ctx, `SELECT COALESCE(max(date)::text,'') FROM prices`).Scan(&d)
	return d, err
}
func Audit(ctx context.Context, s *store.Store, date string, symbols []string) (int, error) {
	if _, e := time.Parse("2006-01-02", date); e != nil {
		return 0, e
	}
	if symbols == nil {
		symbols = []string{}
	}
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		return 0, e
	}
	defer tx.Rollback(ctx)
	// One transaction prevents partial publication; queued changes arriving later remain pending.
	if _, e = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(7712313)`); e != nil {
		return 0, e
	}
	rows, e := tx.Query(ctx, snapshotSQL, date, symbols)
	if e != nil {
		return 0, e
	}
	snapshots := []Snapshot{}
	for rows.Next() {
		var b []byte
		var v Snapshot
		if e = rows.Scan(&b); e != nil {
			rows.Close()
			return 0, e
		}
		if e = json.Unmarshal(b, &v); e != nil {
			rows.Close()
			return 0, e
		}
		Classify(&v)
		snapshots = append(snapshots, v)
	}
	rows.Close()
	if e = rows.Err(); e != nil {
		return 0, e
	}
	count := 0
	for _, v := range snapshots {
		// Track past gaps, rather than counting every healthy stock as repaired.
		var tracked bool
		if e = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM quality_cases WHERE symbol=$1)`, v.Symbol).Scan(&tracked); e != nil {
			return 0, e
		}
		if tracked && (v.Category == "resolved" || v.Category == "pending_recalculation") {
			var first string
			if e = tx.QueryRow(ctx, `SELECT first_date::text FROM quality_cases WHERE symbol=$1`, v.Symbol).Scan(&first); e != nil {
				return 0, e
			}
			if date < first {
				continue
			}
		}
		if !tracked && (v.Category == "resolved" || v.Category == "pending_recalculation") {
			continue
		}
		if !tracked && ((v.Delisted != nil && *v.Delisted < v.From) || (v.Listed != nil && *v.Listed > date)) {
			continue
		}
		if _, e = tx.Exec(ctx, `INSERT INTO quality_cases(symbol,first_date) VALUES($1,$2) ON CONFLICT(symbol) DO UPDATE SET first_date=LEAST(quality_cases.first_date,excluded.first_date)`, v.Symbol, date); e != nil {
			return 0, e
		}
		b, _ := json.Marshal(v)
		_, e = tx.Exec(ctx, `INSERT INTO quality_checks(symbol,date,category,result) SELECT $1,$2,$3,$4 WHERE NOT EXISTS(
 SELECT 1 FROM (SELECT result FROM quality_checks WHERE symbol=$1 AND date=$2 ORDER BY id DESC LIMIT 1)t WHERE t.result=$4::jsonb)`, v.Symbol, date, v.Category, b)
		if e != nil {
			return 0, e
		}
		count++
	}
	return count, tx.Commit(ctx)
}
func RefreshPending(ctx context.Context, s *store.Store) error {
	return RefreshPendingBatch(ctx, s, 250)
}

func RefreshPendingBatch(ctx context.Context, s *store.Store, limit int) error {
	rows, e := s.DB.Query(ctx, `SELECT symbol,from_date::text,queued_at FROM quality_refresh ORDER BY queued_at,symbol LIMIT $1`, limit)
	if e != nil {
		return e
	}
	type pending struct {
		symbol, from string
		queued       time.Time
	}
	items := []pending{}
	for rows.Next() {
		var p pending
		if e = rows.Scan(&p.symbol, &p.from, &p.queued); e != nil {
			rows.Close()
			return e
		}
		items = append(items, p)
	}
	rows.Close()
	if e = rows.Err(); e != nil {
		return e
	}
	if len(items) == 0 {
		return nil
	}
	latest, e := Latest(ctx, s)
	if e != nil || latest == "" {
		return e
	}
	syms := []string{}
	for _, p := range items {
		syms = append(syms, p.symbol)
	}
	dates, e := s.JSON(ctx, `SELECT jsonb_build_object('date',date) FROM (SELECT DISTINCT q.date FROM quality_checks q JOIN quality_refresh r USING(symbol) WHERE q.symbol=ANY($1) AND q.date>=r.from_date UNION SELECT $2::date)d`, syms, latest)
	if e != nil {
		return e
	}
	for _, d := range dates {
		if _, e = Audit(ctx, s, fmt.Sprint(d["date"]), syms); e != nil {
			return e
		}
	}
	for _, p := range items {
		if _, e = s.DB.Exec(ctx, `DELETE FROM quality_refresh WHERE symbol=$1 AND queued_at=$2`, p.symbol, p.queued); e != nil {
			return e
		}
	}
	return nil
}
