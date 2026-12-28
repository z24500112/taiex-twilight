package httpapi

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"sort"
	"sync"
	"time"

	"twstock/internal/research"
)

// DaytradeVersion names the rules of the 隔日當沖參考名單 (2026-12-17):
//   - 資格：近 3 個交易日的平均週轉率大於 4%，即 3 日成交股數各除以當天的
//     有效股數後加總再除以 3；
//   - 做多：月線斜率 ≥ 1%、MACD 訊號線 > 0、OSC > 0；
//   - 做空：月線斜率 ≤ 0.03%、MACD 訊號線 < 0、OSC < 0；
//   - 兩邊都依近 3 日平均週轉率由大到小排列。
//
// 布林位階 (2026-12-17) is shown, not a rule: 快速選股's boll_position, the
// close against the 20-period, 2-deviation bands (middle 0, bands ±10). So
// are 布林帶寬（下軌） and the international 布林帶寬 (2026-12-18), 快速選股's
// bandwidth_lower and bandwidth.
//
// The indicators are 快速選股's own: research.LoadScreen on the same
// unadjusted prices, so a stock's 月線斜率 and MACD read the same on both
// pages. Turnover's shares are the ones 快速選股 divides by (shares).
const DaytradeVersion = "daytrade-list-v1"

const (
	daytradeTurnover  = 0.04
	daytradeLongSlope = 0.01
	// 做空 takes the user's 0.03% as written: a flat or falling 月線.
	daytradeShortSlope = 0.0003
)

type daytradeDisposition struct {
	Start        string `json:"start"`
	End          string `json:"end"`
	MatchMinutes int    `json:"match_minutes"`
}

type daytradeSuspension struct {
	Reason string `json:"reason"`
	End    string `json:"end"`
}

type daytradeItem struct {
	Symbol     string   `json:"symbol"`
	Name       string   `json:"name"`
	Market     string   `json:"market"`
	Close      float64  `json:"close"`
	ChangeRate *float64 `json:"change_rate"`
	VolumeLots float64  `json:"volume_lots"`
	Turnover   float64  `json:"turnover"`
	Turnover3  float64  `json:"turnover3"`
	MA20Slope  *float64 `json:"ma20_slope"`
	DIF        *float64 `json:"dif"`
	MACDSignal *float64 `json:"macd_signal"`
	OSC        *float64 `json:"osc"`
	// BollPosition is 布林位階: the middle band is 0, the bands ±10.
	BollPosition *float64 `json:"boll_position"`
	// BandwidthLower is 布林帶寬（下軌）, the band's width over the lower band;
	// Bandwidth is the international one, over the middle band (2026-12-18).
	BandwidthLower *float64             `json:"bandwidth_lower"`
	Bandwidth      *float64             `json:"bandwidth"`
	Disposition    *daytradeDisposition `json:"disposition"`
	Suspension     *daytradeSuspension  `json:"suspension"`
	Reason         string               `json:"reason,omitempty"`
}

type daytradeList struct {
	Date        string         `json:"date"`
	Latest      string         `json:"latest"`
	Next        string         `json:"next"`
	Days        []string       `json:"days"`
	Algorithm   string         `json:"algorithm"`
	Revision    int64          `json:"data_version"`
	GeneratedAt time.Time      `json:"generated_at"`
	PricesAt    *time.Time     `json:"prices_at"`
	Eligible    int            `json:"eligible"`
	Long        []daytradeItem `json:"long"`
	Short       []daytradeItem `json:"short"`
	Unknown     []daytradeItem `json:"unknown"`
}

// daytradeCache keeps the last lists built, by date and a fingerprint of
// what a list reads: a list reads about a hundred stocks' indicators, a few
// seconds' work, so it is built once per change of its own data, not once
// per visit nor on every revision of the site (the minute backfill bumps
// that every few seconds). Older history it reads too is picked up when a
// list is half an hour old: that one is shown until the new one is there.
type daytradeCache struct {
	mu       sync.Mutex
	lists    map[string]daytradeList
	order    []string
	building map[string]*daytradeBuild
}

// daytradeBuild is a list on its way, for everybody who asks for it.
type daytradeBuild struct {
	done chan struct{}
	list daytradeList
	err  error
}

// daytradeEvery is how often the latest day's list is looked after, so that nobody
// waits for it (KeepDaytrade).
const daytradeEvery = 5 * time.Minute

const daytradeCacheAge = 30 * time.Minute

// get is the list there is, and whether it is to be built anew.
func (c *daytradeCache) get(key string) (list daytradeList, ok, old bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	list, ok = c.lists[key]
	return list, ok, ok && time.Since(list.GeneratedAt) > daytradeCacheAge
}

// count is how many lists are on their way.
func (c *daytradeCache) count() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.building)
}

// build starts a list, or gives the one that is on its way. It goes on when who asked
// first leaves.
func (c *daytradeCache) build(ctx context.Context, key string, list func(context.Context) (daytradeList, error)) *daytradeBuild {
	c.mu.Lock()
	defer c.mu.Unlock()
	if b := c.building[key]; b != nil {
		return b
	}
	b := &daytradeBuild{done: make(chan struct{})}
	if c.building == nil {
		c.building = map[string]*daytradeBuild{}
	}
	c.building[key] = b
	go func() {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Minute)
		defer cancel()
		b.list, b.err = list(ctx)
		if b.err == nil {
			c.put(key, b.list)
		} else {
			log.Printf("daytrade: the list could not be built: %v", b.err)
		}
		c.mu.Lock()
		delete(c.building, key)
		c.mu.Unlock()
		close(b.done)
	}()
	return b
}

// KeepDaytrade keeps the latest day's list at hand until ctx ends.
func (s *Server) KeepDaytrade(ctx context.Context) {
	for {
		if _, _, _, err := s.daytradeList(ctx, ""); err != nil && ctx.Err() == nil {
			log.Printf("daytrade: %v", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(daytradeEvery):
		}
	}
}

func (c *daytradeCache) put(key string, v daytradeList) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.lists == nil {
		c.lists = map[string]daytradeList{}
	}
	if _, ok := c.lists[key]; !ok {
		c.order = append(c.order, key)
	}
	c.lists[key] = v
	for len(c.order) > 8 {
		delete(c.lists, c.order[0])
		c.order = c.order[1:]
	}
}

// daytrade answers the 當沖 page: the list a day's close gives for the next
// business day. Without a date, the latest day with prices.
func (s *Server) daytrade(w http.ResponseWriter, r *http.Request) {
	list, code, msg, err := s.daytradeList(r.Context(), r.URL.Query().Get("date"))
	if err != nil {
		s.dbError(w, err)
		return
	}
	if msg != "" {
		fail(w, code, msg)
		return
	}
	write(w, 200, list)
}

// daytradeList is a day's list, from the cache while its data stays; a
// status and message when the day has none.
func (s *Server) daytradeList(ctx context.Context, date string) (daytradeList, int, string, error) {
	var list daytradeList
	var latest string
	if err := s.S.DB.QueryRow(ctx, `SELECT COALESCE(max(date)::text,'') FROM prices WHERE market IN ('twse','tpex')`).Scan(&latest); err != nil {
		return list, 0, "", err
	}
	if date == "" {
		date = latest
	}
	if _, err := time.Parse(time.DateOnly, date); err != nil {
		return list, 400, "日期格式錯誤", nil
	}
	var open bool
	if err := s.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM calendar WHERE market='all' AND is_open AND date=$1::date)
 AND EXISTS(SELECT 1 FROM prices WHERE market IN ('twse','tpex') AND date=$1::date)`, date).Scan(&open); err != nil {
		return list, 0, "", err
	}
	if !open {
		return list, 404, "這一天沒有收盤資料：請選擇已收盤的交易日", nil
	}
	// The day's and the week's prices, the shares, the dispositions and
	// suspensions still in force, and the next business day.
	var fingerprint string
	if err := s.S.DB.QueryRow(ctx, `SELECT concat_ws(':',
 (SELECT max(revision) FROM prices WHERE market IN ('twse','tpex') AND date BETWEEN $1::date-7 AND $1::date),
 (SELECT max(revision) FROM shares WHERE date<=$1::date),
 (SELECT count(*)||'/'||COALESCE(max(announced_on)::text,'') FROM exchange_dispositions WHERE period_end>=$1::date),
 (SELECT count(*)||'/'||COALESCE(max(revision),0) FROM dataset_records WHERE dataset='TaiwanStockDayTradingSuspension' AND date>=$1::date-30),
 (SELECT min(date) FROM market_calendar WHERE is_open AND date>$1::date))`, date).Scan(&fingerprint); err != nil {
		return list, 0, "", err
	}
	revision := s.S.CurrentRevision(ctx)
	key := fmt.Sprintf("%s:%s:%s", DaytradeVersion, date, fingerprint)
	list, ok, old := s.daytradeLists.get(key)
	if !ok || old {
		b := s.daytradeLists.build(ctx, key, func(ctx context.Context) (daytradeList, error) {
			made, err := s.buildDaytrade(ctx, date)
			made.Revision = revision
			return made, err
		})
		if !ok {
			select {
			case <-b.done:
			case <-ctx.Done():
				return list, 0, "", ctx.Err()
			}
			if b.err != nil {
				return list, 0, "", b.err
			}
			list = b.list
		}
	}
	list.Latest = latest
	return list, 200, "", nil
}

func (s *Server) buildDaytrade(ctx context.Context, date string) (daytradeList, error) {
	out := daytradeList{Date: date, Algorithm: DaytradeVersion, GeneratedAt: time.Now(), Long: []daytradeItem{}, Short: []daytradeItem{}, Unknown: []daytradeItem{}, Days: []string{}}
	rows, err := s.S.DB.Query(ctx, `SELECT date::text FROM calendar WHERE market='all' AND is_open AND date<=$1::date ORDER BY date DESC LIMIT 3`, date)
	if err != nil {
		return out, err
	}
	for rows.Next() {
		var d string
		if err = rows.Scan(&d); err != nil {
			rows.Close()
			return out, err
		}
		out.Days = append([]string{d}, out.Days...)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return out, err
	}
	// When the day's prices came in labels the list; the next business day
	// is the one it is for.
	if err = s.S.DB.QueryRow(ctx, `SELECT COALESCE((SELECT min(date)::text FROM market_calendar WHERE is_open AND date>$1::date),''),
 (SELECT max(finished_at) FROM dataset_schedule_runs WHERE dataset='TaiwanStockPrice' AND target_date=$1::date AND state='completed')`, date).Scan(&out.Next, &out.PricesAt); err != nil {
		return out, err
	}
	// Turnover of each session: its volume over the shares in effect that
	// day. A stock listed within the three sessions has no three-day
	// average; a session without a price row traded nothing.
	rows, err = s.S.DB.Query(ctx, `WITH d AS (SELECT date FROM calendar WHERE market='all' AND is_open AND date<=$1::date ORDER BY date DESC LIMIT 3)
SELECT i.symbol,i.name,i.market,COALESCE(i.listed_on::text,''),COALESCE(i.delisted_on::text,''),
 sum(COALESCE(p.volume,0)::float8/sh.issued)/3,
 max(COALESCE(p.volume,0)::float8/sh.issued) FILTER (WHERE d.date=$1::date)
FROM instruments i CROSS JOIN d
LEFT JOIN prices p ON p.symbol=i.symbol AND p.date=d.date
LEFT JOIN LATERAL(SELECT issued FROM shares WHERE symbol=i.symbol AND date<=d.date ORDER BY date DESC LIMIT 1) sh ON true
WHERE i.kind='stock' AND i.market IN ('twse','tpex') AND (i.listed_on IS NULL OR i.listed_on<=(SELECT min(date) FROM d))
 AND EXISTS(SELECT 1 FROM prices x WHERE x.symbol=i.symbol AND x.date=$1::date)
GROUP BY 1,2,3,4,5
HAVING count(*) FILTER (WHERE sh.issued>0)=3 AND sum(COALESCE(p.volume,0)::float8/sh.issued)/3>$2
ORDER BY 1`, date, daytradeTurnover)
	if err != nil {
		return out, err
	}
	type candidate struct {
		inst      research.Instrument
		turnover  float64
		turnover3 float64
	}
	var candidates []candidate
	for rows.Next() {
		var c candidate
		var today *float64
		c.inst.Kind = "stock"
		if err = rows.Scan(&c.inst.Symbol, &c.inst.Name, &c.inst.Market, &c.inst.Listed, &c.inst.Delisted, &c.turnover3, &today); err != nil {
			rows.Close()
			return out, err
		}
		if today != nil {
			c.turnover = *today
		}
		candidates = append(candidates, c)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return out, err
	}
	out.Eligible = len(candidates)
	// The three indicators and 布林位階, as 快速選股 computes them on this day.
	field := func(id string) research.Condition {
		return research.Condition{Op: ">", Left: research.Operand{Field: id}, Right: research.Operand{Value: 0.0}}
	}
	definition := research.Definition{Markets: []string{"twse", "tpex"}, Entry: research.Condition{Op: "and", Children: []research.Condition{field("ma20_slope"), field("macd_signal"), field("osc"), field("dif"), field("boll_position"), field("bandwidth"), field("bandwidth_lower")}}}
	items := make([]daytradeItem, len(candidates))
	errs := make([]error, len(candidates))
	var wg sync.WaitGroup
	queue := make(chan int)
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range queue {
				c := candidates[i]
				item := daytradeItem{Symbol: c.inst.Symbol, Name: c.inst.Name, Market: c.inst.Market, Turnover: c.turnover, Turnover3: c.turnover3}
				input, err := research.LoadScreen(ctx, s.S, definition, c.inst, date)
				if err != nil {
					errs[i] = err
					continue
				}
				var bar *research.Bar
				for k := len(input.Daily) - 1; k >= 0; k-- {
					if input.Daily[k].Date == date {
						bar = &input.Daily[k]
						break
					}
				}
				if bar == nil || bar.Close <= 0 {
					item.Reason = "這一天沒有收盤價"
					items[i] = item
					continue
				}
				item.Close, item.VolumeLots = bar.Close, bar.Volume/1000
				value := func(k string) *float64 {
					if v, ok := bar.Values[k].(float64); ok {
						return &v
					}
					return nil
				}
				item.ChangeRate, item.MA20Slope, item.DIF, item.MACDSignal, item.OSC = value("change_rate"), value("ma20_slope"), value("dif"), value("macd_signal"), value("osc")
				item.BollPosition = value("boll_position")
				item.Bandwidth, item.BandwidthLower = value("bandwidth"), value("bandwidth_lower")
				if item.MA20Slope == nil || item.MACDSignal == nil || item.OSC == nil {
					item.Reason = "歷史資料不足，無法計算月線斜率或 MACD"
				}
				items[i] = item
			}
		}()
	}
	for i := range candidates {
		queue <- i
	}
	close(queue)
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			return out, err
		}
	}
	symbols := []string{}
	for _, item := range items {
		symbols = append(symbols, item.Symbol)
	}
	// What the next business day holds for day trading: a disposition
	// (matched every N minutes, prepaid) or a suspension of selling first.
	on := out.Next
	if on == "" {
		on = date
	}
	dispositions := map[string]daytradeDisposition{}
	rows, err = s.S.DB.Query(ctx, `SELECT DISTINCT ON (symbol) symbol,period_start::text,period_end::text,match_minutes FROM exchange_dispositions
 WHERE symbol=ANY($1) AND period_start<=$2::date AND period_end>=$2::date AND condition NOT LIKE '%公司債%' ORDER BY symbol,period_end DESC`, symbols, on)
	if err != nil {
		return out, err
	}
	for rows.Next() {
		var symbol string
		var d daytradeDisposition
		if err = rows.Scan(&symbol, &d.Start, &d.End, &d.MatchMinutes); err != nil {
			rows.Close()
			return out, err
		}
		dispositions[symbol] = d
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return out, err
	}
	suspensions := map[string]daytradeSuspension{}
	rows, err = s.S.DB.Query(ctx, `SELECT DISTINCT ON (payload->>'stock_id') payload->>'stock_id',COALESCE(payload->>'reason',''),COALESCE(payload->>'end_date','')
 FROM dataset_records WHERE dataset='TaiwanStockDayTradingSuspension' AND payload->>'stock_id'=ANY($1) AND date<=$2::date
 AND NULLIF(payload->>'end_date','')::date>=$2::date ORDER BY payload->>'stock_id',payload->>'end_date' DESC`, symbols, on)
	if err != nil {
		return out, err
	}
	for rows.Next() {
		var symbol string
		var d daytradeSuspension
		if err = rows.Scan(&symbol, &d.Reason, &d.End); err != nil {
			rows.Close()
			return out, err
		}
		suspensions[symbol] = d
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return out, err
	}
	for _, item := range items {
		if d, ok := dispositions[item.Symbol]; ok {
			item.Disposition = &d
		}
		if d, ok := suspensions[item.Symbol]; ok {
			item.Suspension = &d
		}
		switch {
		case item.Reason != "":
			out.Unknown = append(out.Unknown, item)
		case daytradeLong(item):
			out.Long = append(out.Long, item)
		case daytradeShort(item):
			out.Short = append(out.Short, item)
		}
	}
	for _, list := range [][]daytradeItem{out.Long, out.Short} {
		sort.SliceStable(list, func(i, j int) bool {
			if list[i].Turnover3 == list[j].Turnover3 {
				return list[i].Symbol < list[j].Symbol
			}
			return list[i].Turnover3 > list[j].Turnover3
		})
	}
	return out, nil
}

func daytradeLong(item daytradeItem) bool {
	return item.Turnover3 > daytradeTurnover && item.MA20Slope != nil && *item.MA20Slope >= daytradeLongSlope &&
		item.MACDSignal != nil && *item.MACDSignal > 0 && item.OSC != nil && *item.OSC > 0
}

func daytradeShort(item daytradeItem) bool {
	return item.Turnover3 > daytradeTurnover && item.MA20Slope != nil && *item.MA20Slope <= daytradeShortSlope &&
		item.MACDSignal != nil && *item.MACDSignal < 0 && item.OSC != nil && *item.OSC < 0
}
