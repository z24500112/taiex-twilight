package research

import (
	"context"
	"encoding/json"
	"slices"
	"sort"

	"github.com/jackc/pgx/v5"

	"twstock/internal/analysis"
	"twstock/internal/industryflow"
	"twstock/internal/store"
)

// loadSource is where load reads a stock's rows. dbSource asks the database
// every time. A screenCache answers the same queries for the dates of one
// screening run from rows it read once: a run of 90 days used to read each
// stock's history 90 times.
type loadSource interface {
	// screenStart is the date of the eligible price row lookback rows before
	// end, or fallback where there is none.
	screenStart(ctx context.Context, symbol, end string, lookback int, horn bool, fallback string) (string, error)
	coreRows(ctx context.Context, inst Instrument, start, end string) ([]map[string]any, error)
	foreignTrustRows(ctx context.Context, symbol, start, end string) ([]map[string]any, error)
	// valuationRows are the stored valuation days, valuationOn one derived now.
	valuationRows(ctx context.Context, symbol, start, end string) ([]map[string]any, error)
	valuationOn(ctx context.Context, symbol, date string) (map[string]any, error)
	// industryPlaces are the figures of the stock's industry, by day.
	industryPlaces(ctx context.Context, symbol, start, end string) (map[string]industryflow.Place, error)
	branchDays(ctx context.Context, symbol, start, end string) (map[string]analysis.BranchDay, error)
	datasetRecords(ctx context.Context, symbol, end string, datasets []string) ([]map[string]any, error)
	// holderWeeks are the weeks of holdings in records, which datasetRecords
	// just answered; there may be later ones.
	holderWeeks(records []map[string]any) []analysis.HolderWeek
	// marginDays are the days the exchanges' lists of the securities with
	// margin trading are known and leave the stock out, or have it with a
	// balance on the site.
	marginDays(ctx context.Context, symbol, start, end string) (map[string]bool, error)
	// lending are the lots of the stock lent on each day whose trades are all
	// known, 0 where it is in none of them.
	lending(ctx context.Context, symbol, start, end string) (map[string]float64, error)
	// brokerless are the days the source was asked for the stock's branch
	// report and had none, and so no 主力 and no 八大行庫 either.
	brokerless(ctx context.Context, symbol, start, end string) (map[string]bool, error)
	// unpublished are the days the exchange published no 本益比 of the stock.
	unpublished(ctx context.Context, symbol, start, end string) (map[string]bool, error)
	instrumentEvents(ctx context.Context, symbol string) ([]map[string]any, error)
	publications(ctx context.Context, symbol string) ([]map[string]any, error)
	filings(ctx context.Context, symbol string) (*filings, error)
	// revenueMonths are the months whose tables of every company's revenue
	// have been read from MOPS.
	revenueMonths(ctx context.Context) (map[string]bool, error)
	// indexCloses is an index's official daily closes up to end, in order.
	indexCloses(ctx context.Context, product, end string) ([]indexClose, error)
}

type dbSource struct{ s *store.Store }

// The price rows a finite screening window counts back over. A Bollinger
// horn skips the days a broker confirmed had no trades.
func eligiblePrices(horn bool) string {
	eligible := "p.close>0"
	if horn {
		eligible += " AND NOT EXISTS (SELECT 1 FROM effective_broker_daily b WHERE b.symbol=p.symbol AND b.date=p.date AND b.confirmed_no_trades)"
	}
	return eligible
}

func (d dbSource) screenStart(ctx context.Context, symbol, end string, lookback int, horn bool, fallback string) (string, error) {
	var start string
	err := d.s.DB.QueryRow(ctx, `SELECT coalesce((SELECT p.date::text FROM prices p WHERE p.symbol=$1 AND p.date<=$2::date AND `+eligiblePrices(horn)+` ORDER BY p.date DESC OFFSET $3 LIMIT 1),$4)`, symbol, end, lookback, fallback).Scan(&start)
	return start, err
}

// eligibleDates are all eligible price dates up to end, newest first.
func (d dbSource) eligibleDates(ctx context.Context, symbol, end string, horn bool) ([]string, error) {
	rows, err := d.s.DB.Query(ctx, `SELECT p.date::text FROM prices p WHERE p.symbol=$1 AND p.date<=$2::date AND `+eligiblePrices(horn)+` ORDER BY p.date DESC`, symbol, end)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var date string
		if err = rows.Scan(&date); err != nil {
			return nil, err
		}
		out = append(out, date)
	}
	return out, rows.Err()
}

const coreRowsSQL = `WITH days AS(SELECT DISTINCT date FROM calendar WHERE is_open AND date BETWEEN $2::date AND $3::date UNION SELECT date FROM prices WHERE symbol=$1 AND date BETWEEN $2::date AND $3::date)
 SELECT jsonb_build_object('date',c.date,'open',p.open,'high',p.high,'low',p.low,'close',p.close,'volume',p.volume,'amount',p.amount,'change',p.change,'market',COALESCE(p.market,mp.market,$4),'revision',GREATEST(p.revision,n.revision,b.revision,sh.revision),'source',p.source,'has_price',p.symbol IS NOT NULL,'institution_source',n.source,'broker_source',b.source,'shares_source',sh.source,
 'trust_net',n.trust_buy-n.trust_sell,'foreign_net',n.foreign_buy-n.foreign_sell,'dealer_net',n.dealer_buy-n.dealer_sell,'broker_net',b.top_buy-b.top_sell,'issued',sh.issued,'shares_date',sh.date,'confirmed_zero',COALESCE(b.confirmed_no_trades,false),
 'foreign_buy',n.foreign_buy,'foreign_sell',n.foreign_sell,'trust_buy',n.trust_buy,'trust_sell',n.trust_sell)
 FROM days c LEFT JOIN prices p ON p.symbol=$1 AND p.date=c.date LEFT JOIN institutional n ON n.symbol=$1 AND n.date=c.date
 LEFT JOIN effective_broker_daily b ON b.symbol=$1 AND b.date=c.date
 LEFT JOIN LATERAL(SELECT issued,date,revision,source FROM shares WHERE symbol=$1 AND date<=c.date ORDER BY date DESC LIMIT 1)sh ON true
 LEFT JOIN LATERAL(SELECT market FROM market_periods WHERE symbol=$1 AND from_date<=c.date AND (to_date IS NULL OR to_date>=c.date) ORDER BY from_date DESC LIMIT 1)mp ON true
 WHERE ($5='' OR c.date>=NULLIF($5,'')::date) AND ($6='' OR c.date<=NULLIF($6,'')::date) ORDER BY c.date`

func (d dbSource) rawCoreRows(ctx context.Context, inst Instrument, start, end string) (*cachedRows, error) {
	return d.raw(ctx, start, coreRowsSQL, inst.Symbol, start, end, inst.Market, inst.Listed, inst.Delisted)
}
func (d dbSource) coreRows(ctx context.Context, inst Instrument, start, end string) ([]map[string]any, error) {
	return d.s.JSON(ctx, coreRowsSQL, inst.Symbol, start, end, inst.Market, inst.Listed, inst.Delisted)
}

const foreignTrustSQL = `SELECT to_jsonb(r) FROM foreign_trust_ranks r WHERE symbol=$1 AND date BETWEEN $2::date AND $3::date`

func (d dbSource) foreignTrustRows(ctx context.Context, symbol, start, end string) ([]map[string]any, error) {
	return d.s.JSON(ctx, foreignTrustSQL, symbol, start, end)
}
func (d dbSource) branchDays(ctx context.Context, symbol, start, end string) (map[string]analysis.BranchDay, error) {
	return d.s.BranchDays(ctx, symbol, start, end)
}

const datasetRecordsSQL = `SELECT jsonb_build_object('dataset',dataset,'date',date,'record_key',record_key,'revision',revision,'payload',payload) FROM dataset_records WHERE symbol=$1 AND date<=$2::date AND dataset=ANY($3) ORDER BY date,dataset,record_key`

func (d dbSource) datasetRecords(ctx context.Context, symbol, end string, datasets []string) ([]map[string]any, error) {
	return d.s.JSON(ctx, datasetRecordsSQL, symbol, end, datasets)
}

func (d dbSource) marginDays(ctx context.Context, symbol, start, end string) (map[string]bool, error) {
	rows, err := d.s.DB.Query(ctx, `SELECT date::text FROM margin_days WHERE date BETWEEN $2::date AND $3::date AND NOT $1=ANY(gaps)`, symbol, start, end)
	if err != nil {
		return nil, err
	}
	days, err := pgx.CollectRows(rows, pgx.RowTo[string])
	out := make(map[string]bool, len(days))
	for _, day := range days {
		out[day] = true
	}
	return out, err
}

func (d dbSource) brokerless(ctx context.Context, symbol, start, end string) (map[string]bool, error) {
	return d.days(ctx, `SELECT c.start_date::text FROM coverage c WHERE c.symbol=$1 AND `+brokerlessDay+` AND c.start_date BETWEEN $2::date AND $3::date`, symbol, start, end)
}

func (c *screenCache) brokerless(ctx context.Context, symbol, start, end string) (map[string]bool, error) {
	return c.db.brokerless(ctx, symbol, start, end)
}

// brokerlessDay is the answer to a question for that very day, two days after
// it at the least: until then the source may be late.
const brokerlessDay = `c.dataset='TaiwanStockTradingDailyReport' AND c.start_date=c.end_date AND c.status IN ('source_missing','no_data') AND c.checked_at>c.start_date+interval '2 days'`

func (d dbSource) unpublished(ctx context.Context, symbol, start, end string) (map[string]bool, error) {
	return d.days(ctx, `SELECT date::text FROM valuation_unpublished WHERE symbol=$1 AND date BETWEEN $2::date AND $3::date`, symbol, start, end)
}

func (d dbSource) days(ctx context.Context, sql, symbol, start, end string) (map[string]bool, error) {
	rows, err := d.s.DB.Query(ctx, sql, symbol, start, end)
	if err != nil {
		return nil, err
	}
	days, err := pgx.CollectRows(rows, pgx.RowTo[string])
	out := make(map[string]bool, len(days))
	for _, day := range days {
		out[day] = true
	}
	return out, err
}

func (c *screenCache) unpublished(ctx context.Context, symbol, start, end string) (map[string]bool, error) {
	return c.db.unpublished(ctx, symbol, start, end)
}

func (d dbSource) lending(ctx context.Context, symbol, start, end string) (map[string]float64, error) {
	rows, err := d.s.DB.Query(ctx, `SELECT d.date::text,COALESCE(l.lots,0)::float8 FROM lending_days d LEFT JOIN lending_lots l ON l.symbol=$1 AND l.date=d.date WHERE d.date BETWEEN $2::date AND $3::date`, symbol, start, end)
	if err != nil {
		return nil, err
	}
	out := map[string]float64{}
	var date string
	var lots float64
	_, err = pgx.ForEachRow(rows, []any{&date, &lots}, func() error { out[date] = lots; return nil })
	return out, err
}

func (c *screenCache) lending(ctx context.Context, symbol, start, end string) (map[string]float64, error) {
	if symbol != c.symbol || end > c.end {
		return c.db.lending(ctx, symbol, start, end)
	}
	if c.lent == nil {
		days, err := c.db.lending(ctx, symbol, start, c.end)
		if err != nil {
			return nil, err
		}
		c.lent, c.lentLo = days, start
	}
	if start < c.lentLo {
		return c.db.lending(ctx, symbol, start, end)
	}
	return c.lent, nil
}

func (c *screenCache) marginDays(ctx context.Context, symbol, start, end string) (map[string]bool, error) {
	if symbol != c.symbol || end > c.end {
		return c.db.marginDays(ctx, symbol, start, end)
	}
	if c.margins == nil {
		days, err := c.db.marginDays(ctx, symbol, start, c.end)
		if err != nil {
			return nil, err
		}
		c.margins, c.marginLo = days, start
	}
	if start < c.marginLo {
		return c.db.marginDays(ctx, symbol, start, end)
	}
	return c.margins, nil
}

const instrumentEventsSQL = `SELECT to_jsonb(e) FROM instrument_events e WHERE symbol=$1 ORDER BY start_date`

func (d dbSource) instrumentEvents(ctx context.Context, symbol string) ([]map[string]any, error) {
	return d.s.JSON(ctx, instrumentEventsSQL, symbol)
}

// Only rows attached to independently verified publication evidence are eligible.
// Dataset dates, create_time and fetched_at never stand in for announcement time.
const publicationsSQL = `SELECT jsonb_build_object('dataset',r.dataset,'date',r.date,'record_key',r.record_key,'revision',r.revision,'payload',r.payload,'available_at',p.available_at,'published_at',p.published_at,'source_url',p.source_url,'evidence',p.evidence) FROM dataset_records r JOIN research_publications p ON p.dataset=r.dataset AND p.symbol=r.symbol AND p.period=r.date AND p.record_key=r.record_key AND p.revision=r.revision WHERE r.symbol=$1 AND p.available_at>=p.published_at AND p.source_url<>'' ORDER BY p.available_at,r.date,r.record_key`

func (d dbSource) publications(ctx context.Context, symbol string) ([]map[string]any, error) {
	return d.s.JSON(ctx, publicationsSQL, symbol)
}

// filingTypes are the statement lines the fields are made of.
const filingTypes = `'EPS','Revenue','GrossProfit','OperatingIncome','IncomeAfterTaxes','IncomeAfterTax','TotalAssets','Liabilities','Equity','CashFlowsFromOperatingActivities'`

// filingsSQL are a stock's monthly revenue and statement lines as they are
// now, each with the day the site had it; finance is a company whose
// quarterly reports are due later. Evidence of the announcement, where there
// is some for the figure, is when it counts from.
const filingsSQL = `SELECT jsonb_build_object('dataset',r.dataset,'date',r.date,'payload',r.payload,'finance',i.industry LIKE '%金融%','evidence',p.available_at,
 'known',CASE WHEN r.dataset='TaiwanStockMonthRevenue' THEN NULLIF(r.payload->>'create_time','') ELSE (r.fetched_at AT TIME ZONE 'Asia/Taipei')::date::text END)
 FROM (SELECT DISTINCT ON (dataset,date,record_key) dataset,symbol,date,record_key,revision,payload,fetched_at FROM dataset_records WHERE symbol=$1
  AND (dataset='TaiwanStockMonthRevenue' OR dataset IN ('TaiwanStockFinancialStatements','TaiwanStockBalanceSheet','TaiwanStockCashFlowsStatement') AND payload->>'type' IN (` + filingTypes + `))
  ORDER BY dataset,date,record_key,revision DESC) r
 JOIN instruments i ON i.symbol=r.symbol LEFT JOIN research_publications p ON p.dataset=r.dataset AND p.symbol=r.symbol AND p.period=r.date AND p.record_key=r.record_key AND p.revision=r.revision AND p.available_at>=p.published_at AND p.source_url<>''
 ORDER BY r.date,r.record_key`

func (d dbSource) filings(ctx context.Context, symbol string) (*filings, error) {
	rows, err := d.s.JSON(ctx, filingsSQL, symbol)
	if err != nil {
		return nil, err
	}
	return newFilings(rows), nil
}

func (d dbSource) revenueMonths(ctx context.Context) (map[string]bool, error) {
	rows, err := d.s.DB.Query(ctx, `SELECT month::text FROM revenue_months`)
	if err != nil {
		return nil, err
	}
	months, err := pgx.CollectRows(rows, pgx.RowTo[string])
	out := make(map[string]bool, len(months))
	for _, month := range months {
		out[month] = true
	}
	return out, err
}

func (c *screenCache) revenueMonths(ctx context.Context) (map[string]bool, error) {
	return c.db.revenueMonths(ctx)
}

// cachedRows are the rows of one query with each row's date, decoded as
// store.JSON would. Every answer is a list of its own of the same rows: load
// writes on none of them (TestLoadLeavesItsRowsAsTheyWere), and one that has
// to takes a copy (liveSource).
type cachedRows struct {
	start string
	dates []string
	rows  []map[string]any
}

func (d dbSource) raw(ctx context.Context, start, q string, args ...any) (*cachedRows, error) {
	rows, err := d.s.DB.Query(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := &cachedRows{start: start}
	for rows.Next() {
		var b []byte
		if err = rows.Scan(&b); err != nil {
			return nil, err
		}
		var row map[string]any
		if err = json.Unmarshal(b, &row); err != nil {
			return nil, err
		}
		date, _ := row["date"].(string)
		out.dates = append(out.dates, date)
		out.rows = append(out.rows, row)
	}
	return out, rows.Err()
}

// between are the rows dated from start to end; an empty start has no lower
// bound.
func (c *cachedRows) between(start, end string) []map[string]any {
	out := []map[string]any{}
	for i, date := range c.dates {
		if date >= start && date <= end {
			out = append(out, c.rows[i])
		}
	}
	return out
}

// screenCache serves load for one stock on the dates of a screening run up to
// end. The first query of each kind reads from its start to end, and the
// dates are asked in order, so a later date's narrower query is a part of
// the rows already read. Any query it cannot answer exactly — another stock,
// other parameters, a range it did not read — goes to the database.
type screenCache struct {
	db     dbSource
	symbol string
	end    string

	eligible map[bool][]string
	coreKey  Instrument
	core     *cachedRows
	foreign  *cachedRows
	valued   *cachedRows
	// valuedNow are the valuation days derived while screening.
	valuedNow map[string]map[string]any
	branches  map[string]analysis.BranchDay
	branchLo  string
	names     []string
	records   *cachedRows
	// recordsHeld: the records asked for last are of the cache.
	recordsHeld bool
	weeks       []analysis.HolderWeek
	events      *cachedRows
	pubs        *cachedRows
	filed       *filings
	indices     map[string][]indexClose
	margins     map[string]bool
	marginLo    string
	lent        map[string]float64
	lentLo      string
}

// ScreenLoader reads one stock on the dates of a screening run up to end,
// each date as LoadScreenVersion reads it alone, from rows read once. Ask the
// dates in order.
type ScreenLoader struct{ cache *screenCache }

func NewScreenLoader(s *store.Store, symbol, end string) ScreenLoader {
	return ScreenLoader{newScreenCache(s, symbol, end)}
}
func (l ScreenLoader) Load(ctx context.Context, d Definition, inst Instrument, date, version string) (Input, error) {
	return l.cache.load(ctx, d, inst, date, version)
}

func newScreenCache(s *store.Store, symbol, end string) *screenCache {
	return &screenCache{db: dbSource{s}, symbol: symbol, end: end, eligible: map[bool][]string{}}
}

func (c *screenCache) load(ctx context.Context, d Definition, inst Instrument, date, version string) (Input, error) {
	return load(ctx, c.db.s, c, d, inst, date, date, true, version)
}

func (c *screenCache) screenStart(ctx context.Context, symbol, end string, lookback int, horn bool, fallback string) (string, error) {
	if symbol != c.symbol || end > c.end {
		return c.db.screenStart(ctx, symbol, end, lookback, horn, fallback)
	}
	dates, ok := c.eligible[horn]
	if !ok {
		var err error
		if dates, err = c.db.eligibleDates(ctx, symbol, c.end, horn); err != nil {
			return "", err
		}
		c.eligible[horn] = dates
	}
	// Newest first: skip the dates after end, then count back lookback rows.
	i := sort.Search(len(dates), func(i int) bool { return dates[i] <= end })
	if j := i + lookback; j < len(dates) {
		return dates[j], nil
	}
	return fallback, nil
}

func coreKey(inst Instrument) Instrument {
	return Instrument{Symbol: inst.Symbol, Market: inst.Market, Listed: inst.Listed, Delisted: inst.Delisted}
}

func (c *screenCache) coreRows(ctx context.Context, inst Instrument, start, end string) ([]map[string]any, error) {
	if inst.Symbol != c.symbol || end > c.end {
		return c.db.coreRows(ctx, inst, start, end)
	}
	if c.core == nil {
		rows, err := c.db.rawCoreRows(ctx, inst, start, c.end)
		if err != nil {
			return nil, err
		}
		c.core, c.coreKey = rows, coreKey(inst)
	}
	if coreKey(inst) != c.coreKey || start < c.core.start {
		return c.db.coreRows(ctx, inst, start, end)
	}
	return c.core.between(start, end), nil
}

func (c *screenCache) foreignTrustRows(ctx context.Context, symbol, start, end string) ([]map[string]any, error) {
	if symbol != c.symbol || end > c.end {
		return c.db.foreignTrustRows(ctx, symbol, start, end)
	}
	if c.foreign == nil {
		rows, err := c.db.raw(ctx, start, foreignTrustSQL, symbol, start, c.end)
		if err != nil {
			return nil, err
		}
		c.foreign = rows
	}
	if start < c.foreign.start {
		return c.db.foreignTrustRows(ctx, symbol, start, end)
	}
	return c.foreign.between(start, end), nil
}

func (c *screenCache) branchDays(ctx context.Context, symbol, start, end string) (map[string]analysis.BranchDay, error) {
	if symbol != c.symbol || end > c.end {
		return c.db.branchDays(ctx, symbol, start, end)
	}
	if c.branches == nil {
		days, err := c.db.branchDays(ctx, symbol, start, c.end)
		if err != nil {
			return nil, err
		}
		c.branches, c.branchLo = days, start
	}
	if start < c.branchLo {
		return c.db.branchDays(ctx, symbol, start, end)
	}
	out := map[string]analysis.BranchDay{}
	for date, day := range c.branches {
		if date >= start && date <= end {
			day.Branches = slices.Clone(day.Branches)
			out[date] = day
		}
	}
	return out, nil
}

func (c *screenCache) datasetRecords(ctx context.Context, symbol, end string, datasets []string) ([]map[string]any, error) {
	c.recordsHeld = false
	if symbol != c.symbol || end > c.end {
		return c.db.datasetRecords(ctx, symbol, end, datasets)
	}
	if c.records == nil {
		rows, err := c.db.raw(ctx, "", datasetRecordsSQL, symbol, c.end, datasets)
		if err != nil {
			return nil, err
		}
		c.records, c.names = rows, slices.Sorted(slices.Values(datasets))
	}
	// ScreenDatasets lists them in any order.
	if !slices.Equal(slices.Sorted(slices.Values(datasets)), c.names) {
		return c.db.datasetRecords(ctx, symbol, end, datasets)
	}
	c.recordsHeld = true
	return c.records.between("", end), nil
}

func (c *screenCache) instrumentEvents(ctx context.Context, symbol string) ([]map[string]any, error) {
	if symbol != c.symbol {
		return c.db.instrumentEvents(ctx, symbol)
	}
	if c.events == nil {
		rows, err := c.db.rawUndated(ctx, instrumentEventsSQL, symbol)
		if err != nil {
			return nil, err
		}
		c.events = rows
	}
	return slices.Clone(c.events.rows), nil
}

func (c *screenCache) filings(ctx context.Context, symbol string) (*filings, error) {
	if symbol != c.symbol {
		return c.db.filings(ctx, symbol)
	}
	if c.filed == nil {
		filed, err := c.db.filings(ctx, symbol)
		if err != nil {
			return nil, err
		}
		c.filed = filed
	}
	return c.filed, nil
}

func (c *screenCache) publications(ctx context.Context, symbol string) ([]map[string]any, error) {
	if symbol != c.symbol {
		return c.db.publications(ctx, symbol)
	}
	if c.pubs == nil {
		rows, err := c.db.rawUndated(ctx, publicationsSQL, symbol)
		if err != nil {
			return nil, err
		}
		c.pubs = rows
	}
	return slices.Clone(c.pubs.rows), nil
}

// rawUndated keeps rows that are answered whole, whatever their dates.
func (d dbSource) rawUndated(ctx context.Context, q string, args ...any) (*cachedRows, error) {
	rows, err := d.s.DB.Query(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := &cachedRows{}
	for rows.Next() {
		var b []byte
		if err = rows.Scan(&b); err != nil {
			return nil, err
		}
		var row map[string]any
		if err = json.Unmarshal(b, &row); err != nil {
			return nil, err
		}
		out.rows = append(out.rows, row)
	}
	return out, rows.Err()
}
