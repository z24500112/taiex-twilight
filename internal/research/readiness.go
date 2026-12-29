package research

import (
	"context"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/store"
)

// Whether the data a screening or backtest reads is in (user, 2026-12-22): a
// member who runs conditions on 主力 while the evening's import is still
// bringing the newest day's is told before the run, not left to wonder why
// few stocks match. A day of a source is behind when it has clearly fewer
// stocks than the days before it had.

const (
	readinessChecked = 3  // trading days up to the run's last that are checked
	readinessDays    = 6  // trading days the usual number of stocks is taken from
	readinessRecent  = 10 // calendar days after which a gap is the data center's, not an import's
	readinessShare   = 0.9
	// A dataset is looked up stock by stock: in a whole market, first for one
	// stock in readinessSample, and only a day that seems short for all.
	readinessSample = 8
	readinessWhole  = 800
)

type readinessSource struct {
	ID, Name string
	// count is the stocks a source has on day d.date.
	count string
	// release is the source/dataset of the evening import that brings it.
	release string
	// share of the usual number that counts as in.
	share float64
	note  string
	// records marks a count that can be taken of a sample of the stocks.
	records bool
}

func recordSource(id, name, dataset string, share float64) readinessSource {
	return readinessSource{ID: id, Name: name, release: "stock/" + dataset, share: share, records: true,
		count: `SELECT count(*) FROM prices p WHERE p.date=d.date AND EXISTS(SELECT 1 FROM dataset_records r WHERE r.dataset='` + dataset + `' AND r.symbol=p.symbol AND r.date=p.date)`}
}

// flowSource counts the stocks the day's industries were added up from, at
// part of the day's mark (industryflow.marks).
func flowSource(id, name string, part int, release string) readinessSource {
	return readinessSource{ID: id, Name: name, release: release, share: readinessShare,
		count: fmt.Sprintf(`SELECT COALESCE(max(split_part(p.signature,'|',%d)::int),0) FROM industry_flow_marks p WHERE p.date=d.date`, part)}
}

var readinessSources = []readinessSource{
	{ID: "price", Name: "日行情", count: `SELECT count(*) FROM prices p WHERE p.date=d.date`, release: "stock/TaiwanStockPrice", share: readinessShare},
	// The zeros of the stocks they left alone come later in the evening, with
	// the foreign holdings: the day has its figures without them.
	{ID: "institution", Name: "三大法人買賣超", count: `SELECT count(*) FROM institutional p WHERE p.date=d.date AND p.source<>'official_check'`, release: "stock/TaiwanStockInstitutionalInvestorsBuySell", share: readinessShare},
	{ID: "rank", Name: "外投本比與排名", count: `SELECT count(*) FROM foreign_trust_ranks p WHERE p.date=d.date`, release: "stock/TaiwanStockInstitutionalInvestorsBuySell", share: readinessShare},
	flowSource("flow", "產業資金流向", 3, "stock/TaiwanStockPrice"),
	flowSource("flow_institution", "產業資金流向的法人買賣超", 5, "stock/TaiwanStockInstitutionalInvestorsBuySell"),
	flowSource("flow_broker", "產業資金流向的主力買賣超", 7, "chips/chip-market-daily"),
	{ID: "broker", Name: "主力買賣超（每日前 15 大分點）", count: `SELECT count(*) FROM effective_broker_daily p WHERE p.date=d.date`, release: "chips/chip-market-daily", share: readinessShare},
	{ID: "branch", Name: "區間主力（券商分點明細）", count: `SELECT count(*) FROM broker_branch_days p WHERE p.date=d.date`, release: "stock/TaiwanStockTradingDailyReport", share: readinessShare},
	recordSource("margin", "融資融券", "TaiwanStockMarginPurchaseShortSale", readinessShare),
	recordSource("shareholding", "外資持股", "TaiwanStockShareholding", readinessShare),
	// The day's trades come all at once, after the post-close.
	{ID: "lending", Name: "借券成交", count: `SELECT count(*) FROM lending_days p WHERE p.date=d.date`, release: "stock/TaiwanStockSecuritiesLending", share: 1},
	recordSource("bank", "八大行庫買賣超", "TaiwanStockGovernmentBankBuySell", readinessShare),
	recordSource("valuation", "本益比／淨值比／殖利率", "TaiwanStockPER", readinessShare),
	recordSource("market_value", "市值", "TaiwanStockMarketValue", readinessShare),
	recordSource("daytrade", "當沖資格", "TaiwanStockDayTrading", readinessShare),
	{ID: "minute", Name: "官方分鐘 K", count: `SELECT count(*) FROM official_minute_days p WHERE p.date=d.date AND p.row_count>0`, release: "minute/TaiwanStockKBar", share: readinessShare,
		note: "全市場的官方分鐘 K 通常晚一到兩天補齊"},
	{ID: "index", Name: "大盤指數日線", count: `SELECT count(DISTINCT p.product) FROM market_bars p WHERE p.trading_date=d.date AND p.contract='' AND p.resolution='day' AND p.session='day' AND p.source_kind='official' AND p.product IN ('TAIEX','TPEX')`,
		release: "market/index_daily", share: 1},
	{ID: "holder", Name: "大戶持股（週）", release: "stock/TaiwanStockHoldingSharesPer"},
	// The day's minute bars a Pine script may ask for: settled some time
	// after the day's prices (minutesSettled).
	{ID: sessionSource, Name: "盤中分鐘資料", release: "stock/TaiwanStockPrice"},
}

const sessionSource = "session"

// minutesSettled is whether a day's sampled minute bars are as they will
// stay, as the Pine script notifications wait for them (pinenotify.PlanAt):
// every stock has been checked with the day's prices and no gap found still
// waits for its download. After 22:00 nothing is waited for.
func minutesSettled(ctx context.Context, s *store.Store, day string, now time.Time) (settled bool, err error) {
	err = s.DB.QueryRow(ctx, `SELECT $2::timestamptz>=($1::date+time '22:00') AT TIME ZONE 'Asia/Taipei'
		OR EXISTS(SELECT 1 FROM settings WHERE key='stock-session-audit:'||$1::date::text AND COALESCE((value->>'priced')::boolean,false))
		AND NOT EXISTS(SELECT 1 FROM intraday_recovery g WHERE g.kind='stock' AND g.trading_date=$1::date
			AND g.state IN ('waiting_publication','queued','recovering'))`, day, now).Scan(&settled)
	return settled, err
}

// readinessSourceOf is the source a condition field is read from; "" for one no
// evening import brings (上市天數) or that counts from its announcement.
func readinessSourceOf(field Field) string {
	id := field.ID
	if field.Frequency == "published" || field.Position || !field.Implemented {
		return ""
	}
	if field.Intraday {
		return "minute"
	}
	if holderField(id) {
		return "holder"
	}
	if _, _, ok := marketField(id); ok {
		return "index"
	}
	if _, _, ok := foreignTrustField(id); ok {
		return "rank"
	}
	if _, ok := valuationFieldByID(id); ok {
		return "valuation"
	}
	if f, ok := industryFieldByID(id); ok {
		return f.source
	}
	if _, _, ok := intervalField(id); ok {
		return "branch"
	}
	if chip, ok := wholeChipFieldByID(id); ok {
		if chip.Participant == "broker" {
			return "branch"
		}
		return "institution"
	}
	if chip, ok := chipFieldByID(id); ok {
		if chip.Participant == "broker" {
			return "broker"
		}
		return "institution"
	}
	switch FieldDataset[id] {
	case "TaiwanStockPER":
		return "valuation"
	case "TaiwanStockMarketValue":
		return "market_value"
	case "TaiwanStockMarginPurchaseShortSale":
		return "margin"
	case "TaiwanStockShareholding":
		return "shareholding"
	case "TaiwanStockSecuritiesLending":
		return "lending"
	case "TaiwanStockGovernmentBankBuySell":
		return "bank"
	case "TaiwanStockDayTrading":
		return "daytrade"
	}
	switch id {
	case "foreign_net", "trust_net", "dealer_net", "foreign_days", "trust_days", "dealer_days", "foreign_volume", "trust_volume", "dealer_volume",
		"trust_volume3", "foreign_capital5", "trust_capital5", "dealer_capital5":
		return "institution"
	case "broker_net", "broker_days", "broker_volume", "broker_capital5", "m1", "m5", "m10", "m20":
		return "broker"
	case "listing_days", "market", "suspended", "terminated":
		return ""
	}
	return "price"
}

// BehindDay is a day a source is not all in for. State says how far its
// import is: waiting (from DueAt), importing, finished (and still short) or
// unknown (no import is recorded for the day).
type BehindDay struct {
	Date     string `json:"date"`
	Have     int    `json:"have"`
	Expected int    `json:"expected"`
	State    string `json:"state"`
	DueAt    string `json:"due_at,omitempty"`
}

type BehindSource struct {
	ID     string      `json:"id"`
	Name   string      `json:"name"`
	Fields []string    `json:"fields"`
	Days   []BehindDay `json:"days"`
	Note   string      `json:"note,omitempty"`
}

// Readiness is what a run from Start to End would find. Wanted is today when
// the member asked for the newest day and today's prices are not in yet, so
// End is an earlier day. Complete is the last trading day everything is in
// for, when End is not.
type Readiness struct {
	Start    string         `json:"start"`
	End      string         `json:"end"`
	Wanted   string         `json:"wanted"`
	Complete string         `json:"complete"`
	Items    []BehindSource `json:"items"`
}

// ReadinessNeed is what a run reads. Newest: it runs to today, or to the
// newest day there is. Live: its last day is read from live quotes. Earlier:
// its daily values are those of the trading day before each day (盤中價
// conditions and 當沖 strategies).
type ReadinessNeed struct {
	Fields  map[string]bool
	Start   string
	End     string
	Newest  bool
	Live    bool
	Earlier bool
	// Scripts: it runs Pine scripts, which may ask for the day's minute bars.
	Scripts bool
}

// ScreenNeed is what a screening of d reads.
func ScreenNeed(d ScreenDefinition, start, end string, newest, live bool) ReadinessNeed {
	return ReadinessNeed{Fields: NeededFields(d.Research()), Start: start, End: end, Newest: newest, Live: live, Earlier: d.HasIntraday(), Scripts: len(d.TextScripts()) > 0}
}

// StrategyNeed is what a backtest of d reads, with the screening its pool
// follows.
func StrategyNeed(d Definition, start, end string, newest bool) ReadinessNeed {
	need := ReadinessNeed{Fields: NeededFields(d), Start: start, End: end, Newest: newest,
		Earlier: d.Type == "intraday" || intradayOfStrategy(d.ConditionSets()) != nil}
	if d.Type == "intraday" {
		need.Fields["intraday_price"] = true
	}
	if d.Screen != nil && d.Screen.Definition != nil {
		for id := range NeededFields(d.Screen.Definition.Research()) {
			need.Fields[id] = true
		}
	}
	return need
}

// CheckReadiness compares the last days need reads with the days before them.
// It only counts.
func CheckReadiness(ctx context.Context, s *store.Store, need ReadinessNeed, now time.Time) (Readiness, error) {
	now = now.In(store.TaipeiNow().Location())
	today := now.Format(time.DateOnly)
	out := Readiness{Start: need.Start, End: need.End, Items: []BehindSource{}}
	end, err := time.Parse(time.DateOnly, need.End)
	if err != nil {
		return out, fmt.Errorf("日期格式錯誤")
	}
	// The trading days up to the end with prices, as a run chooses them.
	rows, err := s.DB.Query(ctx, `SELECT date::text FROM (SELECT date FROM calendar WHERE is_open UNION SELECT date FROM prices p WHERE NOT EXISTS(SELECT 1 FROM calendar c WHERE c.date=p.date)) d
 WHERE date<=$1::date AND ($2 OR date<=(SELECT max(date) FROM prices)) ORDER BY d.date DESC LIMIT $3`, need.End, need.Live, readinessDays+1)
	if err != nil {
		return out, err
	}
	days, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil || len(days) == 0 {
		return out, err
	}
	slices.Reverse(days)
	if need.Live && days[len(days)-1] != need.End {
		days = append(days, need.End) // today, before the calendar has it
	}
	last := days[len(days)-1]
	out.End = last
	if out.Start == "" || out.Start > last {
		out.Start = last
	}
	if need.Newest && !need.Live && last < today && now.Hour()*60+now.Minute() >= 13*60+30 {
		var open bool
		if err = s.DB.QueryRow(ctx, `SELECT NOT EXISTS(SELECT 1 FROM market_holidays WHERE date=$1::date) AND NOT EXISTS(SELECT 1 FROM calendar WHERE date=$1::date AND market='all' AND NOT is_open)
 AND (EXTRACT(ISODOW FROM $1::date)<6 OR EXISTS(SELECT 1 FROM calendar WHERE date=$1::date AND is_open))`, today).Scan(&open); err != nil {
			return out, err
		}
		if open {
			out.Wanted = today
		}
	}
	if day, _ := time.Parse(time.DateOnly, today); day.Sub(end) > readinessRecent*24*time.Hour {
		return out, nil // an old range: its gaps are not an import under way
	}

	fields := map[string][]string{}
	for _, f := range Fields {
		if need.Fields[f.ID] {
			if id := readinessSourceOf(f); id != "" {
				fields[id] = append(fields[id], f.Name)
			}
		}
	}
	if fields["price"] == nil {
		fields["price"] = []string{} // every run reads the day's prices
	}
	// The days each source is short on; a source read for the day before does
	// not need the last one.
	short := map[string]bool{}
	stocks := 0
	for _, source := range readinessSources {
		if fields[source.ID] == nil {
			continue
		}
		if source.ID == "holder" {
			item, err := behindHolders(ctx, s, source, last, now)
			if err != nil {
				return out, err
			}
			if item != nil {
				item.Fields = fields[source.ID]
				out.Items = append(out.Items, *item)
			}
			continue
		}
		read := days
		if need.Earlier && source.ID != "minute" {
			read = days[:len(days)-1]
		}
		if need.Live && source.ID == "minute" || len(read) < 2 {
			continue
		}
		counts, err := readinessCounts(ctx, s, source, read, source.records && stocks >= readinessWhole)
		if err != nil {
			return out, err
		}
		if source.ID == "price" {
			stocks = slices.Max(counts)
		}
		item := BehindSource{ID: source.ID, Name: source.Name, Fields: fields[source.ID], Note: source.note}
		for i := max(0, len(read)-readinessChecked); i < len(read); i++ {
			usual := 0
			for j, n := range counts {
				if j != i {
					usual = max(usual, n)
				}
			}
			if float64(counts[i]) >= float64(usual)*source.share {
				continue
			}
			day := BehindDay{Date: read[i], Have: counts[i], Expected: usual}
			if day.State, day.DueAt, err = importState(ctx, s, source.release, read[i], now); err != nil {
				return out, err
			}
			item.Days = append(item.Days, day)
			// The run day that reads this one.
			at := i
			if need.Earlier && source.ID != "minute" {
				at++
			}
			short[days[at]] = true
		}
		if len(item.Days) > 0 {
			out.Items = append(out.Items, item)
		}
	}
	if need.Scripts {
		settled, err := minutesSettled(ctx, s, last, now)
		if err != nil {
			return out, err
		}
		if !settled {
			out.Items = append(out.Items, BehindSource{ID: sessionSource, Name: "盤中分鐘資料", Fields: []string{"Pine 腳本"}, Days: []BehindDay{},
				Note: "當天的分鐘資料還在確認與補齊，用到分鐘 K 的腳本現在算出來的文字可能不完整"})
		}
	}
	if len(short) == 0 {
		return out, nil
	}
	// The last day before the first short one.
	for i := len(days) - 1; i > 0; i-- {
		if short[days[i]] {
			out.Complete = days[i-1]
		}
	}
	return out, nil
}

// readinessCounts are source's stocks on each of days. Of a sample, a day that
// seems short is counted again whole, with the fullest day beside it; the
// others stay the sample's numbers scaled up, which only decide.
func readinessCounts(ctx context.Context, s *store.Store, source readinessSource, days []string, sample bool) ([]int, error) {
	if !sample {
		return countDays(ctx, s, source.count, days)
	}
	counts, err := countDays(ctx, s, source.count+fmt.Sprintf(` AND abs(hashtext(p.symbol)::bigint)%%%d=0`, readinessSample), days)
	if err != nil {
		return nil, err
	}
	most := slices.Max(counts)
	fullest := slices.Index(counts, most)
	again := []int{}
	for i, n := range counts {
		counts[i] = n * readinessSample
		if i == fullest || float64(n) < float64(most)*source.share {
			again = append(again, i)
		}
	}
	if len(again) == 1 {
		return counts, nil
	}
	picked := make([]string, len(again))
	for k, i := range again {
		picked[k] = days[i]
	}
	whole, err := countDays(ctx, s, source.count, picked)
	if err != nil {
		return nil, err
	}
	for i := range counts {
		counts[i] = min(counts[i], whole[slices.Index(again, fullest)])
	}
	for k, i := range again {
		counts[i] = whole[k]
	}
	return counts, nil
}

func countDays(ctx context.Context, s *store.Store, count string, days []string) ([]int, error) {
	rows, err := s.DB.Query(ctx, `SELECT (`+count+`)::int FROM unnest($1::text[]) WITH ORDINALITY x(day,n) CROSS JOIN LATERAL (SELECT x.day::date AS date) d ORDER BY x.n`, days)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[int])
}

// importState is how far the evening import of a source is on a day.
func importState(ctx context.Context, s *store.Store, release, day string, now time.Time) (state, due string, err error) {
	var at time.Time
	var finished bool
	err = s.DB.QueryRow(ctx, `SELECT r.due_at,d.finished_at IS NOT NULL FROM postclose_releases r JOIN postclose_days d USING(day) WHERE r.day=$1::date AND r.source||'/'||r.dataset=$2`, day, release).Scan(&at, &finished)
	switch {
	case err == pgx.ErrNoRows:
		return "unknown", "", nil
	case err != nil:
		return "", "", err
	case finished:
		return "finished", "", nil
	case now.Before(at):
		return "waiting", at.In(now.Location()).Format(time.RFC3339), nil
	}
	return "importing", "", nil
}

// behindHolders: 集保's weekly table is out on the Saturday after its week.
// The newest there should be, up to last, is of the last week that has ended.
func behindHolders(ctx context.Context, s *store.Store, source readinessSource, last string, now time.Time) (*BehindSource, error) {
	monday := func(t time.Time) time.Time { return t.AddDate(0, 0, -((int(t.Weekday()) + 6) % 7)) }
	day, err := time.Parse(time.DateOnly, now.Format(time.DateOnly))
	if err != nil {
		return nil, err
	}
	week := monday(day)
	if day.Weekday() != time.Saturday && day.Weekday() != time.Sunday {
		week = week.AddDate(0, 0, -7)
	}
	if end, _ := time.Parse(time.DateOnly, last); end.Before(week.AddDate(0, 0, 4)) {
		week = monday(end).AddDate(0, 0, -7) // an earlier run reads the week before its own
	}
	var newest string
	if err = s.DB.QueryRow(ctx, `SELECT COALESCE(max(r.date)::text,'') FROM (SELECT symbol FROM prices WHERE date=$1::date ORDER BY amount DESC NULLS LAST LIMIT 20) p
 CROSS JOIN LATERAL (SELECT max(date) AS date FROM dataset_records WHERE dataset='TaiwanStockHoldingSharesPer' AND symbol=p.symbol AND date<=$1::date) r`, last).Scan(&newest); err != nil {
		return nil, err
	}
	if newest >= week.Format(time.DateOnly) {
		return nil, nil
	}
	note := "還沒有任何一週的資料"
	if newest != "" {
		note = "目前最新是 " + newest + " 那一週，這次會用那一週的數字"
	}
	return &BehindSource{ID: source.ID, Name: source.Name, Days: []BehindDay{}, Note: note}, nil
}
