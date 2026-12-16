package realtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"
	"net/url"
	"time"
	"twstock/internal/provider"
	"twstock/internal/security"
	"twstock/internal/store"
)

type Collector struct {
	S           *store.Store
	Redis       *redis.Client
	Vault       *security.Vault
	nextIndices time.Time
}

func (c *Collector) State(ctx context.Context, state, message string, extra map[string]any) {
	if extra == nil {
		extra = map[string]any{}
	}
	extra["state"] = state
	extra["message"] = message
	b, _ := json.Marshal(extra)
	c.S.DB.Exec(ctx, `INSERT INTO realtime_state(id,value) VALUES('collector',$1) ON CONFLICT(id) DO UPDATE SET value=realtime_state.value||excluded.value,updated_at=now()`, b)
}
func (c *Collector) Run(ctx context.Context) error {
	conn, e := c.S.DB.Acquire(ctx)
	if e != nil {
		return e
	}
	defer conn.Release()
	var locked bool
	if e = conn.QueryRow(ctx, "SELECT pg_try_advisory_lock(7712310)").Scan(&locked); e != nil {
		return e
	}
	if !locked {
		return fmt.Errorf("即時收集服務已在執行")
	}
	defer conn.Exec(context.Background(), "SELECT pg_advisory_unlock(7712310)")
	timer := time.NewTicker(10 * time.Second)
	defer timer.Stop()
	var next time.Time
	lastCleanup := ""
	for {
		now := time.Now().In(Taipei)
		if now.Format("2006-01-02") != lastCleanup {
			if e := c.Cleanup(ctx, now); e == nil {
				lastCleanup = now.Format("2006-01-02")
				if err := c.SyncCalendar(ctx); err != nil {
					c.State(ctx, "calendar_pending", "交易日曆更新暫時失敗，將以快照日期核對", nil)
				}
			}
		}
		if !now.Before(next) {
			e = c.Poll(ctx, now)
			if e != nil {
				delay := 30 * time.Second
				state := "error"
				msg := "來源暫時無法連線，保留最後成功資料"
				var pe *provider.Error
				if errors.As(e, &pe) {
					state = pe.Kind
					msg = pe.Message
					if pe.RetryAfter > 0 {
						delay = pe.RetryAfter
					}
					if pe.Kind == "quota" {
						provider.BlockBudget(ctx, c.S, delay)
					}
				}
				next = now.Add(delay)
				c.State(ctx, state, msg, map[string]any{"next_retry": next})
				c.S.FeedAttempt(ctx, "stocks", state, &next, false, now)
			}
		}
		select {
		case <-ctx.Done():
			return nil
		case <-timer.C:
		}
	}
}
func (c *Collector) Poll(ctx context.Context, now time.Time) error { return c.poll(ctx, now, false) }

// Capture performs one explicitly requested snapshot, including outside trading hours.
func (c *Collector) Capture(ctx context.Context) error {
	return c.poll(ctx, time.Now().In(Taipei), true)
}
func (c *Collector) poll(ctx context.Context, now time.Time, manual bool) error {
	var enabled, verified, live bool
	var enc string
	if e := c.S.DB.QueryRow(ctx, `SELECT enabled,sponsor_verified,realtime_enabled,encrypted_token FROM providers WHERE id='finmind'`).Scan(&enabled, &verified, &live, &enc); e != nil {
		return e
	}
	if !enabled || !live || !verified || enc == "" {
		c.State(ctx, "pending_subscription", "待 Sponsor 連線驗證並啟用即時收集", nil)
		return nil
	}
	minutes := now.Hour()*60 + now.Minute()
	if !manual && (minutes < 9*60 || minutes > 15*60+5) {
		c.State(ctx, "closed", "非收集時段；即時看盤僅顯示當日已取得的行情", nil)
		return nil
	}
	var closed, open bool
	if e := c.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM market_holidays WHERE date=$1),EXISTS(SELECT 1 FROM calendar WHERE date=$1 AND is_open)`, now.Format("2006-01-02")).Scan(&closed, &open); e != nil {
		return e
	}
	if !manual && (closed || (!open && (now.Weekday() == time.Saturday || now.Weekday() == time.Sunday))) {
		c.State(ctx, "closed", "今日休市；等待下一交易日行情", nil)
		return nil
	}
	token, e := c.Vault.Decrypt(enc)
	if e != nil {
		return e
	}
	client := provider.New(token)
	client.HTTP.Timeout = 8 * time.Second
	client.Before = func(ctx context.Context) error { return provider.WaitBudget(ctx, c.S, true) }
	rows, e := client.Request(ctx, "taiwan_stock_tick_snapshot", url.Values{"data_id": {""}})
	if e != nil {
		return e
	}
	indices := map[string]bool{"001": false, "101": false}
	current := false
	fresh := false
	for _, r := range rows {
		if _, ok := indices[provider.S(r, "stock_id")]; ok {
			indices[provider.S(r, "stock_id")] = true
		}
		if t, err := ParseTime(provider.S(r, "date")); err == nil && t.In(Taipei).Format("2006-01-02") == now.Format("2006-01-02") {
			current = true
			if now.Sub(t) <= 90*time.Second && !t.After(now.Add(time.Minute)) {
				fresh = true
			}
		}
	}
	if (!indices["001"] || !indices["101"]) && !now.Before(c.nextIndices) {
		c.nextIndices = now.Add(time.Minute)
		indexRows, err := client.Request(ctx, "taiwan_stock_tick_snapshot", url.Values{"data_id": {"001", "101"}})
		if err != nil {
			c.State(ctx, "index_pending", "指數快照待補，個股持續收集", nil)
			var pe *provider.Error
			if errors.As(err, &pe) && pe.Kind == "quota" {
				provider.BlockBudget(ctx, c.S, pe.RetryAfter)
			}
			c.S.FeedAttempt(ctx, "indices", "指數來源暫時不可用", nil, false, now)
		} else {
			rows = append(rows, indexRows...)
			for _, row := range indexRows {
				if at, err := ParseTime(provider.S(row, "date")); err == nil && now.Sub(at) <= 90*time.Second && !at.After(now.Add(time.Minute)) {
					c.S.FeedAttempt(ctx, "indices", "", nil, true, now)
					break
				}
			}
		}
	}
	count, e := c.Save(ctx, rows, now)
	if e != nil {
		return e
	}
	state, message := "collecting", "盤中快照每 10 秒收集；分鐘 K 為採樣資料"
	if !current {
		state, message = "awaiting_current", "來源尚無當日快照，等待今日行情"
	}
	c.State(ctx, state, message, map[string]any{"last_success_at": now, "count": count, "profile_notice": client.ProfileNotice, "next_retry": nil, "calendar_confirmed": open})
	if fresh {
		c.S.FeedAttempt(ctx, "stocks", "", nil, true, now)
	}
	return nil
}
func InSession(t time.Time, market string) bool {
	m := t.In(Taipei).Hour()*60 + t.In(Taipei).Minute()
	if market == "emerging" {
		return m >= 540 && m <= 900
	}
	return (m >= 540 && m <= 815) || (m >= 870 && m <= 871)
}

// VolumeDelta is the volume a snapshot adds to its minute. The day's first
// snapshot has nothing to subtract from; inside the opening minute its
// cumulative volume is all traded since the open, the opening auction
// included, so it is that minute's volume. Later, it is unknown.
func VolumeDelta(previous *Quote, q Quote) (*int64, bool) {
	if (previous == nil || previous.TradingDate != q.TradingDate) && q.TotalVolume != nil && openingMinute(q.FetchedAt) {
		v := *q.TotalVolume
		return &v, false
	}
	if previous == nil || previous.TradingDate != q.TradingDate || q.TotalVolume == nil || previous.TotalVolume == nil {
		return nil, true
	}
	delta := *q.TotalVolume - *previous.TotalVolume
	if delta < 0 || q.FetchedAt.Sub(previous.FetchedAt) > 25*time.Second {
		return nil, true
	}
	return &delta, false
}

// openingMinute is 09:00 in Taipei, when every market's session opens.
func openingMinute(t time.Time) bool {
	t = t.In(Taipei)
	return t.Hour() == 9 && t.Minute() == 0
}
func (c *Collector) Save(ctx context.Context, rows []map[string]any, now time.Time) (int, error) {
	infos, e := c.S.JSON(ctx, `SELECT jsonb_build_object('symbol',symbol,'name',name,'market',market,'kind',kind,'industry',industry) FROM instruments`)
	if e != nil {
		return 0, e
	}
	im := map[string]Instrument{"001": {Name: "加權指數", Market: "index", Kind: "index"}, "101": {Name: "櫃買指數", Market: "index", Kind: "index"}}
	for _, r := range infos {
		im[provider.S(r, "symbol")] = Instrument{provider.S(r, "name"), provider.S(r, "market"), provider.S(r, "kind"), provider.S(r, "industry")}
	}
	prevRows, e := c.S.JSON(ctx, `SELECT payload FROM realtime_quotes`)
	if e != nil {
		return 0, e
	}
	prev := map[string]Quote{}
	for _, r := range prevRows {
		b, _ := json.Marshal(r)
		var q Quote
		if json.Unmarshal(b, &q) == nil {
			prev[q.Symbol] = q
		}
	}
	tx, e := c.S.DB.Begin(ctx)
	if e != nil {
		return 0, e
	}
	defer tx.Rollback(ctx)
	date := now.In(Taipei).Format("2006-01-02")
	tomorrow := now.In(Taipei).AddDate(0, 0, 1).Format("2006-01-02")
	partition := pgx.Identifier{"sampled_minutes_" + now.In(Taipei).Format("20060102")}.Sanitize()
	if _, e = tx.Exec(ctx, fmt.Sprintf("CREATE TABLE IF NOT EXISTS %s PARTITION OF sampled_minutes FOR VALUES FROM ('%s') TO ('%s')", partition, date, tomorrow)); e != nil {
		return 0, e
	}
	batch := &pgx.Batch{}
	count := 0
	seen := map[string]bool{}
	for _, r := range rows {
		symbol := provider.S(r, "stock_id")
		info, ok := im[symbol]
		if !ok || seen[symbol] {
			continue
		}
		seen[symbol] = true
		q, ok := DecodeQuote(r, info, now)
		if !ok {
			continue
		}
		old, exists := prev[symbol]
		if exists && q.SourceTime.Before(old.SourceTime) {
			continue
		}
		b, _ := json.Marshal(q)
		batch.Queue(`INSERT INTO realtime_quotes(symbol,trading_date,source_time,fetched_at,payload) VALUES($1,$2,$3,$4,$5) ON CONFLICT(symbol) DO UPDATE SET trading_date=excluded.trading_date,source_time=excluded.source_time,fetched_at=excluded.fetched_at,payload=excluded.payload WHERE realtime_quotes.source_time<=excluded.source_time`, q.Symbol, q.TradingDate, q.SourceTime, now, b)
		count++
		if q.TradingDate != date || !InSession(now, info.Market) {
			continue
		}
		// Do not extend the closing candle by repeatedly sampling a stale close.
		m := now.Hour()*60 + now.Minute()
		if info.Market != "emerging" && m >= 811 && m < 870 && q.SourceTime.Truncate(time.Minute).Before(now.Truncate(time.Minute)) {
			continue
		}
		var oldPtr *Quote
		if exists {
			oldPtr = &old
		}
		delta, missing := VolumeDelta(oldPtr, q)
		minute := now.In(Taipei).Truncate(time.Minute)
		// Before a stock's first trade of the day its snapshot shows the
		// previous close with a cumulative volume of 0: the minute keeps the
		// row, but its first trade restarts the minute's open, high and low.
		batch.Queue(`INSERT INTO sampled_minutes(date,symbol,minute,session,open,high,low,close,volume,average,last_total,first_at,last_at,missing)
 VALUES($1,$2,$3,$4,$5,$5,$5,$5,$6,$7,$8,$9,$9,$10) ON CONFLICT(date,symbol,minute) DO UPDATE SET
 open=CASE WHEN COALESCE(sampled_minutes.last_total,0)<=0 AND excluded.last_total>0 THEN excluded.open ELSE sampled_minutes.open END,
 high=CASE WHEN COALESCE(sampled_minutes.last_total,0)<=0 AND excluded.last_total>0 THEN excluded.high ELSE GREATEST(sampled_minutes.high,excluded.high) END,
 low=CASE WHEN COALESCE(sampled_minutes.last_total,0)<=0 AND excluded.last_total>0 THEN excluded.low ELSE LEAST(sampled_minutes.low,excluded.low) END,close=excluded.close,
 volume=CASE WHEN sampled_minutes.volume IS NULL OR excluded.volume IS NULL THEN NULL ELSE sampled_minutes.volume+excluded.volume END,
 average=excluded.average,last_total=excluded.last_total,last_at=excluded.last_at,observations=sampled_minutes.observations+1,
 missing=sampled_minutes.missing OR excluded.missing,revision=sampled_minutes.revision+1 WHERE sampled_minutes.last_at<excluded.last_at`, date, symbol, minute, Session(now, info.Market), *q.Close, delta, q.Average, q.TotalVolume, now, missing)
	}
	results := tx.SendBatch(ctx, batch)
	if e = results.Close(); e != nil {
		return 0, e
	}
	if e = tx.Commit(ctx); e != nil {
		return 0, e
	}
	if c.Redis != nil {
		raw, _ := json.Marshal(rows)
		if len(raw) > 0 && len(raw) < 32<<20 {
			key := "realtime:raw"
			pipe := c.Redis.TxPipeline()
			pipe.LPush(ctx, key, raw)
			pipe.LTrim(ctx, key, 0, int64(min(60, (32<<20)/len(raw))-1))
			pipe.Expire(ctx, key, 10*time.Minute)
			pipe.Exec(ctx)
		}
	}
	return count, nil
}
func (c *Collector) Cleanup(ctx context.Context, now time.Time) error {
	cutoff := now.In(Taipei).AddDate(0, 0, -90).Format("20060102")
	rows, e := c.S.DB.Query(ctx, `SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid=i.inhrelid JOIN pg_class p ON p.oid=i.inhparent WHERE p.relname='sampled_minutes' AND p.relnamespace=current_schema()::regnamespace`)
	if e != nil {
		return e
	}
	names := []string{}
	for rows.Next() {
		var name string
		rows.Scan(&name)
		if len(name) == 24 && name[:16] == "sampled_minutes_" && name[16:] < cutoff {
			names = append(names, name)
		}
	}
	rows.Close()
	for _, name := range names {
		if _, e = c.S.DB.Exec(ctx, "DROP TABLE "+pgx.Identifier{name}.Sanitize()); e != nil {
			return e
		}
	}
	_, e = c.S.DB.Exec(ctx, `DELETE FROM intraday_interest WHERE date<$1`, now.AddDate(0, 0, -90).Format("2006-01-02"))
	return e
}
