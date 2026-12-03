package marketdata

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/provider"
	"twstock/internal/store"
)

const activityDataset = "taiex_activity"

type Activity struct {
	Product string    `json:"product"`
	Date    string    `json:"trading_date"`
	Session string    `json:"session"`
	Start   time.Time `json:"start"`
	Source  string    `json:"source"`
	Volume  *float64  `json:"market_volume"`
	Amount  *float64  `json:"market_amount"`
	Missing []string  `json:"missing"`
}

func nonnegative(v *float64) bool {
	return v != nil && !math.IsNaN(*v) && !math.IsInf(*v, 0) && *v >= 0
}
func scaled(v *float64, factor float64) *float64 {
	if !nonnegative(v) {
		return nil
	}
	return ptr(*v * factor)
}
func sumKnown(a, b *float64) *float64 {
	if a == nil || b == nil {
		return nil
	}
	return ptr(*a + *b)
}
func invalidateActivity(b *Bar) {
	if b.Product == "TX" {
		return
	}
	b.MarketVolume = nil
	b.Amount = nil
	b.ActivityMissing = append(b.ActivityMissing, "區間量額不完整")
}
func combinedSource(a, b string) string {
	if a == "" {
		return b
	}
	if b == "" || a == b {
		return a
	}
	return "mixed"
}

// There are no continuous-session executions during the closing call auction.
// Its final cumulative jump belongs to the 13:30 auction, not to missing minutes.
func closingObservation(prior, current time.Time) bool {
	p, t := prior.In(Taipei), current.In(Taipei)
	return p.Format("2006-01-02") == t.Format("2006-01-02") && p.Hour() == 13 && p.Minute() >= 25 && t.Hour() == 13 && t.Minute() == 30 && t.Second() == 0
}
func activityDelta(previous, current *float64, before, at time.Time, limit time.Duration) *float64 {
	if !nonnegative(previous) || !nonnegative(current) || !at.After(before) || at.In(Taipei).Format("2006-01-02") != before.In(Taipei).Format("2006-01-02") || *current < *previous {
		return nil
	}
	if at.Sub(before) > limit && !closingObservation(before, at) {
		return nil
	}
	return ptr(*current - *previous)
}
func activityMissing(a Activity) []string {
	out := []string{}
	if a.Volume == nil {
		out = append(out, "市場成交量缺少連續觀測")
	}
	if a.Amount == nil {
		out = append(out, "市場成交金額缺少連續觀測")
	}
	return out
}
func saveActivity(ctx context.Context, tx pgx.Tx, a Activity) error {
	p, e := json.Marshal(a)
	if e != nil {
		return e
	}
	_, e = tx.Exec(ctx, `INSERT INTO market_activity(product,trading_date,session,start_time,source_kind,payload) VALUES($1,$2,$3,$4,$5,$6)
 ON CONFLICT(product,trading_date,session,start_time,source_kind) DO UPDATE SET payload=excluded.payload,revision=nextval('market_revision_seq'),updated_at=now()
 WHERE market_activity.payload<>excluded.payload`, a.Product, a.Date, a.Session, a.Start, a.Source, p)
	return e
}

// Index realtime_quotes retain the provider's lots. Keep that legacy contract;
// the dedicated market API publishes shares and TWD explicitly.
func normalizeIndexQuote(q map[string]any) {
	q["market_volume"] = nil
	q["market_amount"] = nil
	if v := scaled(number(q, "total_volume"), 1000); v != nil {
		q["market_volume"] = *v
	}
	if v := scaled(number(q, "total_amount"), 1); v != nil {
		q["market_amount"] = *v
	}
	q["market_quantity_unit"] = "股"
	q["market_amount_unit"] = "元"
	q["market_volume_source"] = "sampled"
	q["market_amount_source"] = "sampled"
	q["activity_missing"] = activityMissing(Activity{Volume: number(q, "market_volume"), Amount: number(q, "market_amount")})
}
func sampleActivity(ctx context.Context, tx pgx.Tx, product, date, session string, at, oldTime time.Time, q, old map[string]any) error {
	a := Activity{Product: product, Date: date, Session: session, Start: at.Truncate(time.Minute), Source: "sampled"}
	if provider.S(old, "trading_date") == date && provider.S(old, "session") == session && provider.S(old, "market_quantity_unit") == "股" {
		a.Volume = activityDelta(number(old, "market_volume"), number(q, "market_volume"), oldTime, at, 25*time.Second)
		a.Amount = activityDelta(number(old, "market_amount"), number(q, "market_amount"), oldTime, at, 25*time.Second)
	}
	var raw []byte
	e := tx.QueryRow(ctx, `SELECT payload FROM market_activity WHERE product=$1 AND trading_date=$2 AND session=$3 AND start_time=$4 AND source_kind='sampled'`, product, date, session, a.Start).Scan(&raw)
	if e != nil && e != pgx.ErrNoRows {
		return e
	}
	if e == nil {
		var previous Activity
		if e = json.Unmarshal(raw, &previous); e != nil {
			return e
		}
		a.Volume = sumKnown(previous.Volume, a.Volume)
		a.Amount = sumKnown(previous.Amount, a.Amount)
	}
	a.Missing = activityMissing(a)
	return saveActivity(ctx, tx, a)
}

// FinMind's cumulative TotalDealVolume is lots; TotalDealMoney is million TWD.
// Require five-second continuity in the supported 91-day historical window.
func normalizeActivity(t Task, raw []map[string]any, c Calendar) ([]Activity, error) {
	type observation struct {
		at             time.Time
		volume, amount *float64
	}
	samples := map[time.Time]observation{}
	for _, r := range raw {
		if provider.S(r, "date") != t.Start {
			continue
		}
		at := stamp(t.Start, provider.S(r, "Time"))
		if at.IsZero() {
			return nil, fmt.Errorf("市場量額時間格式異常")
		}
		if _, _, _, _, ok := c.Session(at, "TAIEX"); !ok {
			continue
		}
		v, m := scaled(number(r, "TotalDealVolume"), 1000), scaled(number(r, "TotalDealMoney"), 1e6)
		if v == nil || m == nil {
			return nil, fmt.Errorf("市場量額欄位缺漏或格式異常")
		}
		if prev, ok := samples[at]; ok && (*prev.volume != *v || *prev.amount != *m) {
			return nil, fmt.Errorf("市場量額同時間資料衝突")
		}
		samples[at] = observation{at, v, m}
	}
	if len(samples) == 0 {
		return nil, &provider.Error{Kind: "not_published", Message: "來源尚未提供市場成交量額", RetryAfter: store.MissingDataRetry(t.Attempt)}
	}
	ordered := make([]observation, 0, len(samples))
	for _, o := range samples {
		ordered = append(ordered, o)
	}
	sort.Slice(ordered, func(i, j int) bool { return ordered[i].at.Before(ordered[j].at) })
	buckets := map[time.Time]Activity{}
	last := map[time.Time]time.Time{}
	for i, o := range ordered {
		minute := o.at.Truncate(time.Minute)
		a := Activity{Product: "TAIEX", Date: t.Start, Session: "day", Start: minute, Source: "official"}
		if i > 0 {
			p := ordered[i-1]
			a.Volume = activityDelta(p.volume, o.volume, p.at, o.at, 5*time.Second)
			a.Amount = activityDelta(p.amount, o.amount, p.at, o.at, 5*time.Second)
		} else if o.at.Equal(stamp(t.Start, "09:00:00")) && *o.volume == 0 && *o.amount == 0 {
			a.Volume = ptr(0)
			a.Amount = ptr(0)
		}
		if prior, ok := buckets[minute]; ok {
			a.Volume = sumKnown(prior.Volume, a.Volume)
			a.Amount = sumKnown(prior.Amount, a.Amount)
		} else if o.at.Second() != 0 {
			a.Volume = nil
			a.Amount = nil
		}
		buckets[minute] = a
		last[minute] = o.at
	}
	out := []Activity{}
	// Persist explicit unknowns as well: a later complete response can repair them.
	for at, end := stamp(t.Start, "09:00:00"), stamp(t.Start, "13:30:00"); !at.After(end); at = at.Add(time.Minute) {
		a, ok := buckets[at]
		if !ok {
			a = Activity{Product: "TAIEX", Date: t.Start, Session: "day", Start: at, Source: "official"}
		}
		if at.Before(end) && last[at].Before(at.Add(55*time.Second)) {
			a.Volume = nil
			a.Amount = nil
		}
		a.Missing = activityMissing(a)
		out = append(out, a)
	}
	return out, nil
}

func (w *Worker) saveActivityImport(ctx context.Context, tx pgx.Tx, t Task, rows []map[string]any, c Calendar) (int, error) {
	values, e := normalizeActivity(t, rows, c)
	if e != nil {
		return 0, e
	}
	raw, e := json.Marshal(rows)
	if e != nil {
		return 0, e
	}
	if _, e = tx.Exec(ctx, `INSERT INTO market_raw(dataset,query_date,payload) VALUES($1,$2,$3) ON CONFLICT(dataset,query_date) DO UPDATE SET payload=excluded.payload,fetched_at=now()`, "TAIEX:"+activityDataset, t.Start, raw); e != nil {
		return 0, e
	}
	missing := 0
	for _, a := range values {
		if e = saveActivity(ctx, tx, a); e != nil {
			return 0, e
		}
		if a.Volume == nil || a.Amount == nil {
			missing++
		}
	}
	if e = finishItem(ctx, tx, t, len(values)); e != nil {
		return 0, e
	}
	state, message := "complete", "市場分鐘量額已核對"
	if missing > 0 {
		state = "partial"
		message = fmt.Sprintf("%d 個分鐘量額區間尚待來源修訂", missing)
		if _, e = tx.Exec(ctx, `UPDATE job_items SET state='pending',retry_kind='source_missing',next_run=now()+$2::interval,message=$3,finished_at=NULL WHERE id=$1`, t.ID, fmt.Sprintf("%f seconds", store.MissingDataRetry(t.Attempt).Seconds()), message); e != nil {
			return 0, e
		}
	}
	_, e = tx.Exec(ctx, `INSERT INTO market_completeness(product,dataset,query_date,state,rows,message) VALUES('TAIEX',$1,$2,$3,$4,$5) ON CONFLICT(product,dataset,query_date) DO UPDATE SET state=excluded.state,rows=excluded.rows,message=excluded.message,checked_at=now()`, activityDataset, t.Start, state, len(values)-missing, message)
	if e != nil {
		return 0, e
	}
	return len(values), tx.Commit(ctx)
}

func (r Repository) attachActivity(ctx context.Context, items []Bar, product, start, end string) error {
	rows, e := r.S.DB.Query(ctx, `SELECT payload,revision FROM market_activity WHERE product=$1 AND trading_date BETWEEN $2::date AND $3::date ORDER BY start_time,(source_kind='official') DESC`, product, start, end)
	if e != nil {
		return e
	}
	defer rows.Close()
	type evidence struct {
		a        Activity
		revision int64
	}
	byTime := map[int64][]evidence{}
	for rows.Next() {
		var raw []byte
		var rev int64
		if e = rows.Scan(&raw, &rev); e != nil {
			return e
		}
		var a Activity
		if e = json.Unmarshal(raw, &a); e != nil {
			return e
		}
		key := a.Start.Unix()
		byTime[key] = append(byTime[key], evidence{a, rev})
	}
	if e = rows.Err(); e != nil {
		return e
	}
	for i := range items {
		b := &items[i]
		for _, v := range byTime[b.Start.Unix()] {
			if v.a.Date != b.Date || v.a.Session != b.Session {
				continue
			}
			if b.MarketVolume == nil && v.a.Volume != nil {
				b.MarketVolume = v.a.Volume
				b.MarketVolumeSource = v.a.Source
			}
			if b.Amount == nil && v.a.Amount != nil {
				b.Amount = v.a.Amount
				b.MarketAmountSource = v.a.Source
			}
			if v.revision > b.Revision {
				b.Revision = v.revision
			}
		}
		b.ActivityMissing = activityMissing(Activity{Volume: b.MarketVolume, Amount: b.Amount})
	}
	return nil
}

// A stable bootstrap key makes restarts idempotent; normal schedules maintain it.
func (w *Worker) bootstrapActivity(ctx context.Context, now time.Time) error {
	var exists bool
	if e := w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM market_schedule_runs WHERE dataset='initial-market-activity-v1')`).Scan(&exists); e != nil || exists {
		return e
	}
	c, e := (Repository{w.S}).Calendar(ctx)
	if e != nil {
		return e
	}
	tasks := []Task{}
	today := Day(now.In(Taipei).Format("2006-01-02"))
	for d := today.AddDate(0, 0, -1); !d.Before(today.AddDate(0, 0, -91)); d = d.AddDate(0, 0, -1) {
		date := d.Format("2006-01-02")
		if c[date] {
			tasks = append(tasks, Task{Product: "TAIEX", Dataset: activityDataset, Start: date, End: date})
		}
	}
	if len(tasks) == 0 {
		return nil
	}
	_, e = w.Queue(ctx, "initial-market-activity-v1", today.AddDate(0, 0, -1).Format("2006-01-02"), tasks, nil)
	return e
}
