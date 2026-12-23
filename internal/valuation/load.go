package valuation

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Querier is what Load reads with: a pool or a transaction.
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// Statement is one line of a report as the provider gives it.
type Statement struct {
	End, Type, Visible string
	Value              float64
}

// Lines the reports are read from. The provider names the income statement's
// profit of the parent's owners like the balance sheet's equity.
var (
	incomeTypes  = []string{"EPS", "Revenue", "GrossProfit", "OperatingIncome", "PreTaxIncome", "IncomeBeforeIncomeTax", "TAX", "IncomeAfterTaxes", "IncomeAfterTax", "EquityAttributableToOwnersOfParent"}
	balanceTypes = []string{"EquityAttributableToOwnersOfParent", "Equity", "Liabilities", "TotalAssets"}
	cashTypes    = []string{"CashFlowsFromOperatingActivities", "NetCashInflowFromOperatingActivities"}
)

// Periods puts the lines of the three statements together by period. The
// income statement covers the months since the company's last report of the
// year: three, or six for one that reports half years. A lone December
// report in the first year of the data could be a quarter or a year and is
// left out. The cash flow statement is year to date.
func Periods(income, balance, cash []Statement) []Period {
	type lines map[string]Statement
	collect := func(rows []Statement) map[string]lines {
		out := map[string]lines{}
		for _, r := range rows {
			if out[r.End] == nil {
				out[r.End] = lines{}
			}
			out[r.End][r.Type] = r
		}
		return out
	}
	incomes, balances, flows := collect(income), collect(balance), collect(cash)
	ends := make([]string, 0, len(incomes))
	for end := range incomes {
		if t, err := time.Parse(time.DateOnly, end); err == nil && t.Month()%3 == 0 && t.AddDate(0, 0, 1).Day() == 1 {
			ends = append(ends, end)
		}
	}
	sort.Strings(ends)
	pick := func(l lines, types ...string) *float64 {
		for _, name := range types {
			if r, ok := l[name]; ok {
				v := r.Value
				return &v
			}
		}
		return nil
	}
	var out []Period
	for i, end := range ends {
		at := monthIndex(end)
		months := at%12 + 1
		if i > 0 {
			if before := monthIndex(ends[i-1]); before/12 == at/12 {
				months = at - before
			}
		}
		if i == 0 && months == 12 {
			continue
		}
		l := incomes[end]
		p := Period{End: end, Months: months, EPS: pick(l, "EPS"), Revenue: pick(l, "Revenue"), Gross: pick(l, "GrossProfit"), Operating: pick(l, "OperatingIncome"),
			PreTax: pick(l, "PreTaxIncome", "IncomeBeforeIncomeTax"), Tax: pick(l, "TAX"), AfterTax: pick(l, "IncomeAfterTaxes", "IncomeAfterTax"),
			Net:    pick(l, "EquityAttributableToOwnersOfParent", "IncomeAfterTaxes", "IncomeAfterTax"),
			Equity: pick(balances[end], "EquityAttributableToOwnersOfParent", "Equity"), Liabilities: pick(balances[end], "Liabilities"), Assets: pick(balances[end], "TotalAssets")}
		for _, r := range l {
			p.Visible = max(p.Visible, r.Visible)
		}
		if flow := pick(flows[end], cashTypes...); flow != nil {
			if months == at%12+1 {
				p.OperatingCash = flow
			} else if i > 0 {
				if before := pick(flows[ends[i-1]], cashTypes...); before != nil {
					v := *flow - *before
					p.OperatingCash = &v
				}
			}
		}
		out = append(out, p)
	}
	return out
}

// statementRows reads one statement's lines. A report counts from its filing
// deadline, or from the day the site had it when that came first: the
// provider states no publication time.
func statementRows(ctx context.Context, db Querier, symbol, dataset string, types []string, finance bool) ([]Statement, error) {
	rows, err := db.Query(ctx, `SELECT DISTINCT ON (date,payload->>'type') date::text,payload->>'type',(payload->>'value')::double precision,
 (fetched_at AT TIME ZONE 'Asia/Taipei')::date::text FROM dataset_records
 WHERE dataset=$1 AND symbol=$2 AND payload->>'type'=ANY($3) AND jsonb_typeof(payload->'value')='number'
 ORDER BY date,payload->>'type',revision DESC,record_key`, dataset, symbol, types)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Statement, error) {
		var s Statement
		err := row.Scan(&s.End, &s.Type, &s.Value, &s.Visible)
		s.Visible = min(s.Visible, FilingDeadline(s.End, finance))
		return s, err
	})
}

// Load reads a stock's inputs up to day.
func Load(ctx context.Context, db Querier, symbol, day string) (*Company, error) {
	return load(ctx, db, symbol, day, day)
}

// load reads the inputs of every day from first to day.
func load(ctx context.Context, db Querier, symbol, first, day string) (*Company, error) {
	c := &Company{Symbol: symbol}
	if err := db.QueryRow(ctx, `SELECT i.industry,COALESCE(p.issued_shares,0)::double precision FROM instruments i LEFT JOIN company_profiles p USING(symbol) WHERE i.symbol=$1`,
		symbol).Scan(&c.Industry, &c.Issued); err != nil {
		return nil, err
	}
	income, err := statementRows(ctx, db, symbol, "TaiwanStockFinancialStatements", incomeTypes, isFinance(c.Industry))
	if err != nil {
		return nil, err
	}
	balance, err := statementRows(ctx, db, symbol, "TaiwanStockBalanceSheet", balanceTypes, isFinance(c.Industry))
	if err != nil {
		return nil, err
	}
	cash, err := statementRows(ctx, db, symbol, "TaiwanStockCashFlowsStatement", cashTypes, isFinance(c.Industry))
	if err != nil {
		return nil, err
	}
	c.Periods = Periods(income, balance, cash)

	rows, err := db.Query(ctx, `SELECT DISTINCT ON (y,m) y*12+m-1,(payload->>'revenue')::double precision,COALESCE(NULLIF(payload->>'create_time',''),'9999-12-31')
 FROM dataset_records, LATERAL (SELECT (payload->>'revenue_year')::int y,(payload->>'revenue_month')::int m) k
 WHERE dataset='TaiwanStockMonthRevenue' AND symbol=$1 AND jsonb_typeof(payload->'revenue')='number' ORDER BY y,m,revision DESC`, symbol)
	if err != nil {
		return nil, err
	}
	if c.Months, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Month, error) {
		var m Month
		err := row.Scan(&m.Index, &m.Revenue, &m.Visible)
		if len(m.Visible) > 10 {
			m.Visible = m.Visible[:10]
		}
		m.Visible = min(m.Visible, RevenueDeadline(m.Index))
		return m, err
	}); err != nil {
		return nil, err
	}

	// The last trading day of each week of the history, and day's own.
	rows, err = db.Query(ctx, `WITH weeks AS (SELECT DISTINCT ON (date_trunc('week',date)) date,close::double precision AS close FROM prices
  WHERE symbol=$1 AND date<=$2::date AND date>=($3::date-interval '5 years') AND close>0 ORDER BY date_trunc('week',date),date DESC)
 SELECT w.date::text,w.close,COALESCE((r.payload->>'PBR')::double precision,0),COALESCE((r.payload->>'dividend_yield')::double precision,0),
  COALESCE((s.payload->>'NumberOfSharesIssued')::double precision,0) FROM weeks w
 LEFT JOIN LATERAL (SELECT payload FROM dataset_records WHERE dataset='TaiwanStockPER' AND symbol=$1 AND date=w.date LIMIT 1) r ON true
 LEFT JOIN LATERAL (SELECT payload FROM dataset_records WHERE dataset='TaiwanStockShareholding' AND symbol=$1 AND date<=w.date AND date>w.date-14 ORDER BY date DESC LIMIT 1) s ON true
 ORDER BY w.date`, symbol, day, first)
	if err != nil {
		return nil, err
	}
	if c.Points, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Point, error) {
		var p Point
		return p, row.Scan(&p.Date, &p.Close, &p.PB, &p.Yield, &p.Issued)
	}); err != nil {
		return nil, err
	}

	rows, err = db.Query(ctx, `SELECT payload->>'year',COALESCE((payload->>'CashEarningsDistribution')::double precision,0)+COALESCE((payload->>'CashStatutorySurplus')::double precision,0),
  COALESCE((payload->>'StockEarningsDistribution')::double precision,0)+COALESCE((payload->>'StockStatutorySurplus')::double precision,0),
  COALESCE(NULLIF(payload->>'AnnouncementDate',''),NULLIF(payload->>'CashExDividendTradingDate',''),NULLIF(payload->>'StockExDividendTradingDate',''),date::text)
 FROM dataset_records WHERE dataset='TaiwanStockDividend' AND symbol=$1 ORDER BY date,record_key`, symbol)
	if err != nil {
		return nil, err
	}
	if c.Declared, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Declaration, error) {
		var d Declaration
		return d, row.Scan(&d.Term, &d.Cash, &d.Stock, &d.Date)
	}); err != nil {
		return nil, err
	}

	rows, err = db.Query(ctx, `SELECT DISTINCT date::text FROM dataset_records WHERE symbol=$1 AND dataset IN ('TaiwanStockSplitPrice','TaiwanStockParValueChange','TaiwanStockCapitalReductionReferencePrice') ORDER BY 1`, symbol)
	if err != nil {
		return nil, err
	}
	if c.Splits, err = pgx.CollectRows(rows, pgx.RowTo[string]); err != nil {
		return nil, err
	}

	rows, err = db.Query(ctx, `SELECT news_id,(published_at AT TIME ZONE 'Asia/Taipei')::date::text,kind,analysts,target::double precision,detail FROM consensus_estimates
 WHERE symbol=$1 ORDER BY published_at,news_id`, symbol)
	if err != nil {
		return nil, err
	}
	c.Surveys, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Survey, error) {
		var s Survey
		var detail []byte
		if err := row.Scan(&s.ID, &s.Date, &s.Kind, &s.Analysts, &s.Target, &detail); err != nil {
			return s, err
		}
		return s, json.Unmarshal(detail, &s.Detail)
	})
	return c, err
}

// Declaration is one dividend a company declared, for the term it names:
// 114年, 115年第2季 or 114年下半年.
type Declaration struct {
	Term        string
	Cash, Stock float64
	Date        string
}

// Dividends adds up each fiscal year's declarations. The year is whole when
// it was declared at once, or its last quarter or half is among them.
func Dividends(rows []Declaration) []Dividend {
	years := map[int]*Dividend{}
	for _, r := range rows {
		var year int
		if n, err := fmt.Sscanf(r.Term, "%d年", &year); n != 1 || err != nil || year <= 0 {
			continue
		}
		if year < 1911 {
			year += 1911
		}
		d := years[year]
		if d == nil {
			d = &Dividend{Year: year}
			years[year] = d
		}
		d.Cash += r.Cash
		d.Stock += r.Stock
		part := strings.Contains(r.Term, "季") || strings.Contains(r.Term, "半年")
		d.Whole = d.Whole || !part || strings.Contains(r.Term, "第4季") || strings.Contains(r.Term, "下半年") || strings.Contains(r.Term, "後半年")
	}
	out := make([]Dividend, 0, len(years))
	for _, d := range years {
		out = append(out, *d)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Year < out[j].Year })
	return out
}
