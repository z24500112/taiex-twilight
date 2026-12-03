package marketdata

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/jackc/pgx/v5"
	"math"
	"net/url"
	"strings"
	"time"
	"twstock/internal/provider"
	"twstock/internal/realtime"
)

func (w *Worker) collect(ctx context.Context) {
	lastFutures := time.Time{}
	for ctx.Err() == nil {
		c, e := (Repository{w.S}).Calendar(ctx)
		if e == nil {
			now := time.Now().In(Taipei)
			_, _, _, _, active := c.Session(now, "TX")
			var enabled bool
			w.S.DB.QueryRow(ctx, `SELECT enabled AND realtime_enabled AND sponsor_verified FROM providers WHERE id='finmind'`).Scan(&enabled)
			// One startup snapshot supplies the most recent close even outside
			// trading hours. sample() retains stale quotes without fabricating bars.
			if enabled && (lastFutures.IsZero() || active && time.Since(lastFutures) >= 30*time.Second) {
				lastFutures = time.Now()
				client, err := w.client(ctx, true)
				if err == nil {
					rows, err := client.Request(ctx, "taiwan_futures_snapshot", url.Values{"data_id": {"TXF"}})
					if err == nil {
						for _, r := range rows {
							code := provider.S(r, "futures_id")
							if code == "" {
								code = provider.S(r, "code")
							}
							var month string
							if w.S.DB.QueryRow(ctx, `SELECT month FROM market_contracts WHERE snapshot_id=$1`, code).Scan(&month) != nil {
								continue
							}
							w.sample(ctx, "TX", month, r, c, false)
						}
					}
					msg := "即時報價收集中"
					if err != nil {
						msg = "即時來源連線失敗，保留最後資料"
						var pe *provider.Error
						var retry *time.Time
						if errors.As(err, &pe) {
							msg = pe.Message
							if pe.Kind == "quota" {
								provider.BlockBudget(ctx, w.S, pe.RetryAfter)
							}
							if pe.RetryAfter > 0 {
								v := time.Now().Add(pe.RetryAfter)
								retry = &v
							}
						}
						w.S.FeedAttempt(ctx, "futures", msg, retry, false, now)
					} else {
						fresh := false
						for _, row := range rows {
							t, e := realtime.ParseTime(provider.S(row, "date"))
							if e == nil && now.Sub(t) < 90*time.Second && !t.After(now.Add(time.Minute)) {
								fresh = true
							}
						}
						if fresh {
							w.S.FeedAttempt(ctx, "futures", "", nil, true, now)
						}
					}
					w.S.DB.Exec(ctx, `INSERT INTO market_collector_status(id,message) VALUES('TX',$1) ON CONFLICT(id) DO UPDATE SET updated_at=now(),message=excluded.message`, msg)
				}
			}
			// Reuse the stock collector's shared index snapshots; zero upstream calls.
			for id, p := range map[string]string{"001": "TAIEX", "101": "TPEX"} {
				var raw []byte
				if w.S.DB.QueryRow(ctx, `SELECT payload FROM realtime_quotes WHERE symbol=$1`, id).Scan(&raw) == nil {
					var q map[string]any
					if json.Unmarshal(raw, &q) == nil {
						w.sample(ctx, p, "", q, c, true)
					}
				}
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(10 * time.Second):
		}
	}
}
func (w *Worker) sample(ctx context.Context, product, contract string, q map[string]any, c Calendar, normalized bool) {
	w.sampleAt(ctx, product, contract, q, c, normalized, time.Now())
}
func (w *Worker) sampleAt(ctx context.Context, product, contract string, q map[string]any, c Calendar, normalized bool, now time.Time) {
	clock := provider.S(q, "date")
	if normalized {
		clock = provider.S(q, "source_time")
	}
	t, err := time.Parse(time.RFC3339Nano, clock)
	if err != nil {
		t, err = realtime.ParseTime(clock)
	}
	if err != nil {
		return
	}
	t = t.In(Taipei)
	date, session, _, end, ok := c.ContractSession(t, product, contract)
	if !ok {
		return
	}
	price := number(q, "close")
	if price == nil || *price <= 0 {
		return
	}
	q["product"] = product
	q["contract"] = contract
	q["trading_date"] = date
	q["session"] = session
	q["source_time"] = t.Format(time.RFC3339Nano)
	q["fetched_at"] = now.Format(time.RFC3339)
	q["price_unit"] = "點"
	q["quantity_unit"] = nil
	if product == "TX" {
		q["quantity_unit"] = "口"
		q["total_amount"] = nil
	} else {
		normalizeIndexQuote(q)
	}
	q["source"] = "市場即時報價"
	p, _ := json.Marshal(q)
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return
	}
	defer tx.Rollback(ctx)
	tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, "market-quote:"+product+contract)
	var oldRaw []byte
	_ = tx.QueryRow(ctx, `SELECT payload FROM market_quotes WHERE product=$1 AND contract=$2`, product, contract).Scan(&oldRaw)
	var old map[string]any
	json.Unmarshal(oldRaw, &old)
	oldTime, _ := time.Parse(time.RFC3339Nano, provider.S(old, "source_time"))
	if !t.After(oldTime) {
		return
	}
	_, e = tx.Exec(ctx, `INSERT INTO market_quotes(product,contract,payload) VALUES($1,$2,$3) ON CONFLICT(product,contract) DO UPDATE SET payload=excluded.payload,updated_at=now()`, product, contract, p)
	if e != nil {
		return
	}
	// Keep stale quotes as last close but do not turn them into fresh minute bars.
	if now.Sub(t) > 2*time.Minute || t.After(now.Add(time.Minute)) {
		tx.Commit(ctx)
		return
	}
	if product != "TX" {
		if sampleActivity(ctx, tx, product, date, session, t, oldTime, q, old) != nil {
			return
		}
	}
	m := t.Truncate(time.Minute)
	b := Bar{Product: product, Contract: contract, Date: date, Session: session, Start: m, End: m.Add(time.Minute), Open: price, High: price, Low: price, Close: price, Source: "sampled", Forming: true, Missing: []string{"盤中採樣，非完整逐筆成交"}}
	if b.End.After(end) {
		b.End = end
	}
	if product == "TX" {
		v, prior := number(q, "total_volume"), number(old, "total_volume")
		if v != nil && prior != nil && provider.S(old, "trading_date") == date && provider.S(old, "session") == session && t.Sub(oldTime) <= 75*time.Second && *v >= *prior {
			b.Volume = ptr(*v - *prior)
			b.Missing = append(b.Missing, "成交量由累積量差估算")
		} else {
			b.Missing = append(b.Missing, "缺少連續累積量觀測")
		}
	}
	var previous []byte
	if tx.QueryRow(ctx, `SELECT payload FROM market_bars WHERE product=$1 AND contract=$2 AND resolution='1' AND start_time=$3 AND source_kind='sampled'`, product, contract, m).Scan(&previous) == nil {
		var a Bar
		if json.Unmarshal(previous, &a) == nil {
			a.High = ptr(math.Max(*a.High, *price))
			a.Low = ptr(math.Min(*a.Low, *price))
			a.Close = price
			if a.Volume != nil && b.Volume != nil {
				a.Volume = ptr(*a.Volume + *b.Volume)
			} else {
				a.Volume = nil
			}
			b = a
		}
	}
	if SaveBar(ctx, tx, b, "1") != nil {
		return
	}
	tx.Commit(ctx)
}
func (r Repository) Quotes(ctx context.Context, id string) (map[string]any, error) {
	product, contract, ok := ParseID(id)
	if !ok {
		return nil, nil
	}
	c, e := r.Calendar(ctx)
	if e != nil {
		return nil, e
	}
	now := time.Now().In(Taipei)
	date, session, _, _, active := c.Session(now, product)
	if contract == "NEAR" {
		ex, e := r.Expiries(ctx, c)
		if e != nil {
			return nil, e
		}
		if date == "" {
			date = now.Format("2006-01-02")
		}
		contract = Near(date, ex)
	}
	var raw []byte
	e = r.S.DB.QueryRow(ctx, `SELECT payload FROM market_quotes WHERE product=$1 AND contract=$2`, product, contract).Scan(&raw)
	if e != nil {
		if !errors.Is(e, pgx.ErrNoRows) {
			return nil, e
		}
		e = r.S.DB.QueryRow(ctx, `SELECT payload FROM market_bars WHERE product=$1 AND contract=$2 AND resolution='day' AND source_kind='official' ORDER BY start_time DESC LIMIT 1`, product, contract).Scan(&raw)
		if e == nil {
			var b Bar
			if e = json.Unmarshal(raw, &b); e != nil {
				return nil, e
			}
			q := map[string]any{"status": "最近正式收盤", "product": product, "contract": contract, "source_time": b.End, "trading_date": b.Date, "session": b.Session, "open": b.Open, "high": b.High, "low": b.Low, "close": b.Close, "change": b.Change, "total_volume": b.Volume, "source": "正式盤後行情", "price_unit": "點"}
			if product != "TX" {
				q["market_volume"] = b.MarketVolume
				q["market_amount"] = b.Amount
				q["market_quantity_unit"] = "股"
				q["market_amount_unit"] = "元"
				q["market_volume_source"] = "official"
				q["market_amount_source"] = "official"
				q["activity_missing"] = activityMissing(Activity{Volume: b.MarketVolume, Amount: b.Amount})
			}
			if b.Change != nil && b.Close != nil && *b.Close-*b.Change > 0 {
				q["change_rate"] = *b.Change / (*b.Close - *b.Change) * 100
			}
			return q, nil
		}
		if !errors.Is(e, pgx.ErrNoRows) {
			return nil, e
		}
		return map[string]any{"status": "尚無即時報價", "product": product, "contract": contract}, nil
	}
	q := map[string]any{}
	if e = json.Unmarshal(raw, &q); e != nil {
		return nil, e
	}
	t, _ := time.Parse(time.RFC3339Nano, provider.S(q, "source_time"))
	status := "最近收盤"
	if active {
		status = "報價已過期"
		if time.Since(t) < 90*time.Second && provider.S(q, "trading_date") == date && provider.S(q, "session") == session {
			status = "即時更新"
		}
	}
	q["status"] = status
	for k := range q {
		if strings.Contains(strings.ToLower(k), "token") {
			delete(q, k)
		}
	}
	return q, nil
}
