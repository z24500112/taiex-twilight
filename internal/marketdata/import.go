package marketdata

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/jackc/pgx/v5"
	"net/url"
	"strings"
	"time"
	"twstock/internal/provider"
	"twstock/internal/store"
)

type Task struct {
	ID                           int64
	Job                          int64
	Product, Dataset, Start, End string
	Attempt                      int
	Execution                    string
	Through, RetryKind           string
	SavedRows                    int
}

func Query(t Task) (string, url.Values) {
	q := url.Values{"start_date": {t.Start}}
	switch t.Dataset {
	case activityDataset:
		q.Set("dataset", "TaiwanStockStatisticsOfOrderBookAndTrade")
	case "index_daily":
		q.Set("dataset", "TaiwanStockPrice")
		id := t.Product
		if id == "TPEX" {
			id = "TPEx"
		}
		q.Set("data_id", id)
		q.Set("end_date", t.End)
	case "future_daily":
		q.Set("dataset", "TaiwanFuturesDaily")
		q.Set("data_id", "TX")
		q.Set("end_date", t.End)
	case "taiex_minute":
		q.Set("dataset", "TaiwanStockKBar")
		q.Set("data_id", "TAIEX")
	case "tpex_minute":
		q.Set("dataset", "TaiwanStockEvery5SecondsIndex")
	case "future_minute":
		q.Set("dataset", "TaiwanFuturesKBar")
		q.Set("data_id", "TX")
	case "contracts":
		q = url.Values{"dataset": {"TaiwanFutOptTickInfo"}}
	case "expiry":
		q.Set("dataset", "TaiwanFuturesFinalSettlementPrice")
		q.Set("data_id", "TX")
		q.Set("end_date", t.End)
	}
	return "data", q
}
func number(r map[string]any, keys ...string) *float64 {
	for _, k := range keys {
		if n := provider.N(r, k); n != nil {
			return n
		}
	}
	return nil
}
func stamp(date, clock string) time.Time {
	if len(clock) == 5 {
		clock += ":00"
	}
	t, _ := time.ParseInLocation("2006-01-02 15:04:05", date+" "+clock, Taipei)
	return t
}
func Normalize(t Task, raw []map[string]any, c Calendar) ([]Bar, []map[string]any) {
	bars := map[string]Bar{}
	kept := []map[string]any{}
	for _, r := range raw {
		d := provider.S(r, "date")
		if len(d) > 10 {
			d = d[:10]
		}
		if d < t.Start || d > t.End {
			continue
		}
		if t.Dataset == "tpex_minute" && (provider.S(r, "stock_id") != "TPExIndex" || provider.S(r, "kind") != "tpex") {
			continue
		}
		b := Bar{Product: t.Product, Date: d, Session: "day", Source: "official", Missing: []string{}, Open: number(r, "open"), High: number(r, "max", "high"), Low: number(r, "min", "low"), Close: number(r, "close"), Change: number(r, "spread"), Volume: number(r, "Trading_Volume", "volume")}
		if t.Product == "TX" {
			b.Contract = provider.S(r, "contract_date")
			if !monthPattern.MatchString(b.Contract) {
				continue
			}
		}
		if strings.HasSuffix(t.Dataset, "daily") {
			b.Start = stamp(d, "09:00:00")
			b.End = stamp(d, "13:30:00")
			if t.Product == "TX" {
				b.Start = stamp(d, "08:45:00")
				b.End = stamp(d, "13:45:00")
				if ex := c.ContractExpiry(b.Contract); !ex.IsZero() && ex.Format("2006-01-02") == d {
					b.End = stamp(d, "13:30:00")
				}
				if provider.S(r, "trading_session") == "after_market" {
					b.Session = "night"
					prior, ok := c.Previous(Day(d))
					if !ok {
						b.Missing = append(b.Missing, "缺少前一交易日曆")
						b.Start = Day(d).Add(-9 * time.Hour)
					} else {
						b.Start = prior.Add(15 * time.Hour)
					}
					b.End = b.Start.Add(14 * time.Hour)
					b.Change = nil
				} else {
					b.Settlement = number(r, "settlement_price")
					b.OpenInterest = number(r, "open_interest")
				}
			}
		} else {
			tm := provider.S(r, "minute")
			if tm == "" {
				tm = provider.S(r, "time")
			}
			b.Start = stamp(d, tm)
			if b.Start.IsZero() {
				continue
			}
			trade, session, _, _, ok := c.ContractSession(b.Start, t.Product, b.Contract)
			if !ok {
				continue
			}
			b.Date = trade
			b.Session = session
			b.End = b.Start.Add(time.Minute)
			if t.Dataset == "future_minute" && b.Volume != nil {
				b.Volume = ptr(*b.Volume / 2)
			} // Source KBar aggregates double-sided tick quantities; store single-sided contracts.
			if t.Dataset == "tpex_minute" {
				v := number(r, "price")
				b.Open = v
				b.High = v
				b.Low = v
				b.Close = v
				b.Start = b.Start.Truncate(time.Minute)
				b.End = b.Start.Add(time.Minute)
			}
		}
		if t.Product != "TX" {
			if strings.HasSuffix(t.Dataset, "daily") {
				b.MarketVolume = b.Volume
				b.Amount = number(r, "Trading_money")
				b.MarketVolumeSource = "official"
				b.MarketAmountSource = "official"
				b.ActivityMissing = activityMissing(Activity{Volume: b.MarketVolume, Amount: b.Amount})
			}
			b.Volume = nil
		}
		kept = append(kept, r)
		if !Valid(b) {
			continue
		}
		key := b.Contract + "/" + b.Start.Format(time.RFC3339)
		if old, ok := bars[key]; ok && t.Dataset == "tpex_minute" {
			b = Merge(old, b)
		}
		bars[key] = b
	}
	return sortedBars(bars), kept
}
func (w *Worker) save(ctx context.Context, t Task, rows []map[string]any, c Calendar) (int, error) {
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return 0, e
	}
	defer tx.Rollback(ctx)
	// Fence expired workers before updating either raw or normalized data.
	var lockedID int64
	e = tx.QueryRow(ctx, `SELECT id FROM job_items WHERE id=$1 AND execution_id::text=$2 AND state='running' AND lease_until>now() FOR UPDATE`, t.ID, t.Execution).Scan(&lockedID)
	if e != nil {
		return 0, fmt.Errorf("工作租約已失效")
	}
	if t.Dataset == activityDataset {
		return w.saveActivityImport(ctx, tx, t, rows, c)
	}
	if t.Dataset == "contracts" || t.Dataset == "expiry" {
		n := 0
		for _, r := range rows {
			m, code, expiry, source := "", "", "", ""
			if t.Dataset == "contracts" {
				code = provider.S(r, "code")
				if !strings.HasPrefix(code, "TXF") || len(code) != 5 {
					continue
				}
				m = strings.ReplaceAll(provider.S(r, "date"), "/", "")
			} else {
				m = provider.S(r, "contract_month")
				expiry = provider.S(r, "date")
				source = "期交所最後結算資料"
			}
			if !monthPattern.MatchString(m) {
				continue
			}
			if e = SaveContract(ctx, tx, m, code, expiry, source); e != nil {
				return 0, e
			}
			n++
		}
		if n == 0 {
			return 0, fmt.Errorf("合約資料尚未發布")
		}
		if e = finishItem(ctx, tx, t, n); e != nil {
			return 0, e
		}
		return n, tx.Commit(ctx)
	}
	bars, kept := Normalize(t, rows, c)
	if len(kept) == 0 || len(bars) == 0 {
		if len(rows) > 0 {
			return 0, fmt.Errorf("來源回應未包含可辨識的本時段行情")
		}
		return 0, &provider.Error{Kind: "not_published", Message: "來源尚未提供本時段資料，等待發布或修訂", RetryAfter: store.MissingDataRetry(t.Attempt)}
	}
	p, _ := json.Marshal(kept)
	_, e = tx.Exec(ctx, `INSERT INTO market_raw(dataset,query_date,payload) VALUES($1,$2,$3) ON CONFLICT(dataset,query_date) DO UPDATE SET payload=excluded.payload,fetched_at=now()`, t.Product+":"+t.Dataset, t.Start, p)
	if e != nil {
		return 0, e
	}
	missingMinutes, e := persistNormalized(ctx, tx, t, bars, c)
	if e != nil {
		return 0, e
	}
	if e = finishItem(ctx, tx, t, len(bars)); e != nil {
		return 0, e
	}
	var publication time.Time
	if strings.HasSuffix(t.Dataset, "minute") {
		_, publication = minuteGaps(t.Product, t.Start, bars, c, store.TaipeiNow())
	}
	if t.Dataset == "future_minute" && t.Through != "" {
		// An evening on the last physical date belongs to a later daily run.
		// Keep physical coverage above intact for subsequent correction jobs.
		missing, _ := minuteGaps(t.Product, t.Start, bars, c, store.TaipeiNow())
		missingMinutes, e = unverifiedMinutes(ctx, tx, t.Product, t.Start, missing, t.Through)
		if e != nil {
			return 0, e
		}
		if !publication.IsZero() && publication.In(Taipei).Format("2006-01-02") > t.Through {
			publication = time.Time{}
		}
	}
	if missingMinutes > 0 || !publication.IsZero() {
		next := time.Now().Add(store.MissingDataRetry(t.Attempt))
		kind, msg := "source_missing", fmt.Sprintf("已保存 %d 根正式 K 棒，%d 個分鐘區間尚待核對；沿用原工作等待修訂", len(bars), missingMinutes)
		if !publication.IsZero() && (missingMinutes == 0 || publication.Before(next)) {
			next = publication
		}
		if missingMinutes == 0 {
			kind = "publication"
			msg = "已保存已發布時段；等待夜盤所屬交易日正式資料發布"
		}
		_, e = tx.Exec(ctx, `UPDATE job_items SET state='pending',retry_kind=$2,next_run=$3,message=$4,finished_at=NULL,
 attempts=CASE WHEN $2='publication' THEN GREATEST(attempts-1,0) ELSE attempts END WHERE id=$1`, t.ID, kind, next, msg)
		if e != nil {
			return 0, e
		}
		if _, e = tx.Exec(ctx, `INSERT INTO job_attempt_history(job_id,item_id,attempt,state,message,row_count) VALUES($1,$2,$3,'pending',$4,$5)`, t.Job, t.ID, t.Attempt, msg, len(bars)); e != nil {
			return 0, e
		}
	}
	return len(bars), tx.Commit(ctx)
}

// Shared by an atomic import and calendar-only reclassification of saved raw evidence.
func persistNormalized(ctx context.Context, tx pgx.Tx, t Task, bars []Bar, c Calendar) (int, error) {
	var e error
	res := "1"
	if strings.HasSuffix(t.Dataset, "daily") {
		res = "day"
	}
	if t.Dataset == "future_minute" {
		if err := lockFuturesDay(ctx, tx, t.Start); err != nil {
			return 0, err
		}
	}
	// Keep unchanged revisions, remove only rows withdrawn from this complete response.
	_, e = tx.Exec(ctx, `CREATE TEMP TABLE market_import_keys(contract text,start_time timestamptz) ON COMMIT DROP`)
	if e != nil {
		return 0, e
	}
	keys := make([][]any, 0, len(bars))
	for _, b := range bars {
		keys = append(keys, []any{b.Contract, b.Start})
	}
	_, e = tx.CopyFrom(ctx, pgx.Identifier{"market_import_keys"}, []string{"contract", "start_time"}, pgx.CopyFromRows(keys))
	if e != nil {
		return 0, e
	}
	_, e = tx.Exec(ctx, `DELETE FROM market_bars b WHERE product=$1 AND resolution=$2 AND source_kind='official' AND CASE WHEN $2='day' THEN trading_date BETWEEN $3::date AND $4::date ELSE (start_time AT TIME ZONE 'Asia/Taipei')::date=$3::date END
 AND ($2='day' OR b.product<>'TX' OR (b.trading_date+time '16:40') AT TIME ZONE 'Asia/Taipei'<=now())
 AND NOT EXISTS(SELECT 1 FROM market_import_keys k WHERE k.contract=b.contract AND k.start_time=b.start_time)`, t.Product, res, t.Start, t.End)
	if e != nil {
		return 0, e
	}
	contractsSaved := map[string]bool{}
	for _, b := range bars {
		if b.Contract != "" && !contractsSaved[b.Contract] {
			if e = SaveContract(ctx, tx, b.Contract, "", "", ""); e != nil {
				return 0, e
			}
			contractsSaved[b.Contract] = true
		}
		if e = SaveBar(ctx, tx, b, res); e != nil {
			return 0, e
		}
	}
	missingMinutes := 0
	for d := Day(t.Start); !d.After(Day(t.End)); d = d.AddDate(0, 0, 1) {
		date := d.Format("2006-01-02")
		if res == "day" && !c[date] {
			continue
		}
		n := 0
		for _, b := range bars {
			bd := b.Date
			if res == "1" {
				bd = b.Start.Format("2006-01-02")
			}
			if bd == date {
				n++
			}
		}
		state, msg := "complete", ""
		if n == 0 {
			state = "no_data"
			msg = "來源沒有有效行情；休市或未成交時不補零"
		}
		if res == "1" {
			missing, publication := minuteGaps(t.Product, date, bars, c, store.TaipeiNow())
			dayMissing, err := unverifiedMinutes(ctx, tx, t.Product, date, missing, "")
			if err != nil {
				return 0, err
			}
			missingMinutes += dayMissing
			if dayMissing > 0 {
				state = "partial"
				msg = fmt.Sprintf("%d 個已到發布時間的分鐘區間尚待核對，保留缺段", dayMissing)
			} else if !publication.IsZero() {
				state = "waiting_publication"
				msg = "已發布時段已核對；其餘夜盤等待所屬交易日發布"
			}
		}
		_, e = tx.Exec(ctx, `INSERT INTO market_completeness(product,dataset,query_date,state,rows,message) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(product,dataset,query_date) DO UPDATE SET state=excluded.state,rows=excluded.rows,message=excluded.message,checked_at=now()`, t.Product, t.Dataset, date, state, n, msg)
		if e != nil {
			return 0, e
		}
	}
	return missingMinutes, nil
}

// An absent minute is unknown, never a zero-volume observation. For futures,
// audit the near contract; sparse far months remain visible as their own gaps.
func MinuteGaps(product, date string, bars []Bar, c Calendar) int {
	missing, _ := minuteGaps(product, date, bars, c, time.Time{})
	return len(missing)
}

// A physical date can contain the previous session, today's day session, and
// the NEXT trading day's night session. Audit only sessions already published.
func minuteGaps(product, date string, bars []Bar, c Calendar, asOf time.Time) ([]Bar, time.Time) {
	seen := map[string]bool{}
	exp := map[string]string{}
	for _, b := range bars {
		if b.Contract != "" {
			d := c.ContractExpiry(b.Contract)
			if !d.IsZero() {
				exp[b.Contract] = d.Format("2006-01-02")
			}
		}
	}
	for _, b := range bars {
		if product != "TX" || b.Contract == Near(b.Date, exp) {
			seen[b.Start.In(Taipei).Format("2006-01-02 15:04")] = true
		}
	}
	missing := []Bar{}
	var nextPublication time.Time
	d := Day(date)
	for n := 0; n < 1440; n++ {
		t := d.Add(time.Duration(n) * time.Minute)
		trade, session, _, end, ok := c.Session(t, product)
		if !ok {
			continue
		}
		contract := ""
		if product == "TX" {
			contract = Near(trade, exp)
			_, _, _, end, ok = c.ContractSession(t, product, contract)
			if !ok || !t.Before(end) {
				continue
			}
		}
		due := Day(trade).Add(16 * time.Hour)
		if product == "TX" {
			due = Day(trade).Add(16*time.Hour + 40*time.Minute)
		}
		if product == "TPEX" {
			due = Day(trade).Add(17*time.Hour + 40*time.Minute)
		}
		if !asOf.IsZero() && due.After(asOf) {
			if nextPublication.IsZero() || due.Before(nextPublication) {
				nextPublication = due
			}
			continue
		}
		if !seen[t.Format("2006-01-02 15:04")] {
			missing = append(missing, Bar{Contract: contract, Date: trade, Session: session, Start: t})
		}
	}
	return missing, nextPublication
}
func finishItem(ctx context.Context, tx pgx.Tx, t Task, n int) error {
	_, e := tx.Exec(ctx, `UPDATE job_items SET state='completed',retry_kind='',row_count=$3,message='已保存正式資料',lease_until=NULL,finished_at=now() WHERE id=$1 AND execution_id::text=$2`, t.ID, t.Execution, n)
	return e
}

func unverifiedMinutes(ctx context.Context, tx pgx.Tx, product, physical string, missing []Bar, through string) (int, error) {
	verified := map[tickSessionDay]bool{}
	count := 0
	for _, m := range missing {
		if through != "" && m.Date > through {
			continue
		}
		if product != "TX" {
			count++
			continue
		}
		key := tickSessionDay{m.Contract, m.Date, m.Session}
		ok, known := verified[key]
		if !known {
			err := tx.QueryRow(ctx, `SELECT coalesce(tx_tick_volume_matches($1,$2,$3,$4),market_daily_volume_verified('TX',$1,$2,$3))`, m.Contract, m.Date, m.Session, physical).Scan(&ok)
			if err != nil {
				return 0, err
			}
			verified[key] = ok
		}
		if !ok {
			count++
		}
	}
	return count, nil
}

type tickSessionDay struct{ contract, day, session string }
