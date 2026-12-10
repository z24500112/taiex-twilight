package jobs

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"twstock/internal/provider"
	"twstock/internal/store"

	"github.com/jackc/pgx/v5"
)

// errNotIssuerETF is an ETF the issuer does not list, or lists as holding no
// domestic stocks: its quarters are skipped.
var errNotIssuerETF = errors.New("投信清單沒有這檔國內股票 ETF")

// issuerETFs caches each issuer's list of its ETFs for a day.
var issuerETFs = struct {
	sync.Mutex
	lists map[string]map[string]provider.IssuerETF
	at    map[string]time.Time
}{lists: map[string]map[string]provider.IssuerETF{}, at: map[string]time.Time{}}

func issuerETF(ctx context.Context, o *provider.Official, issuer, ticker string) (provider.IssuerETF, error) {
	issuerETFs.Lock()
	defer issuerETFs.Unlock()
	if time.Since(issuerETFs.at[issuer]) > 24*time.Hour {
		var list map[string]provider.IssuerETF
		var err error
		switch issuer {
		case "cathay":
			list, err = o.CathayETFs(ctx)
		case "capital":
			list, err = o.CapitalETFs(ctx)
		case "uob":
			list, err = o.UOBETFs(ctx)
		case "fuhwa":
			list, err = o.FuhwaETFs(ctx)
		case "kgi":
			list, err = o.KGIETFs(ctx)
		case "ezmoney":
			list, err = o.EzmoneyETFs(ctx)
		case "mega":
			list, err = o.MegaETFs(ctx)
		}
		if err != nil {
			return provider.IssuerETF{}, err
		}
		issuerETFs.lists[issuer], issuerETFs.at[issuer] = list, time.Now()
	}
	etf, ok := issuerETFs.lists[issuer][ticker]
	if !ok || etf.Domestic != nil && !*etf.Domestic {
		return etf, errNotIssuerETF
	}
	return etf, nil
}

// issuerPortfolio reads an issuer's portfolio of an ETF at a quarter's end:
// last is its last trading day, announced the next one. tests replace it.
var issuerPortfolio = func(ctx context.Context, o *provider.Official, issuer, ticker string, last, announced time.Time) (*provider.ETFPortfolio, error) {
	switch issuer {
	case "yuanta":
		body, err := o.YuantaPortfolio(ctx, ticker, announced)
		if err != nil {
			return nil, err
		}
		return provider.ParseYuantaPortfolio(body, ticker)
	case "cathay":
		etf, err := issuerETF(ctx, o, issuer, ticker)
		if err != nil {
			return nil, err
		}
		body, err := o.CathayPortfolio(ctx, etf.Code, last)
		if err != nil {
			return nil, err
		}
		return provider.ParseCathayPortfolio(body, ticker, last)
	case "capital":
		etf, err := issuerETF(ctx, o, issuer, ticker)
		if err != nil {
			return nil, err
		}
		body, err := o.CapitalPortfolio(ctx, etf.Code, announced)
		if err != nil {
			return nil, err
		}
		return provider.ParseCapitalPortfolio(body, ticker)
	case "uob":
		etf, err := issuerETF(ctx, o, issuer, ticker)
		if err != nil {
			return nil, err
		}
		body, err := o.UOBPortfolio(ctx, etf.Code, announced)
		if err != nil {
			return nil, err
		}
		return provider.ParseUOBPortfolio(body, ticker)
	case "fuhwa":
		etf, err := issuerETF(ctx, o, issuer, ticker)
		if err != nil {
			return nil, err
		}
		body, err := o.FuhwaPortfolio(ctx, etf.Code, last)
		if err != nil {
			return nil, err
		}
		return provider.ParseFuhwaPortfolio(body, ticker)
	case "nomura":
		body, err := o.NomuraPortfolio(ctx, ticker, last)
		if err != nil {
			return nil, err
		}
		return provider.ParseNomuraPortfolio(body, ticker)
	case "kgi":
		// 凱基's list names its ETFs by the exchange's short name.
		if o.Store == nil {
			return nil, fmt.Errorf("凱基投信需要 ETF 名稱")
		}
		var name string
		if err := o.Store.DB.QueryRow(ctx, `SELECT name FROM instruments WHERE symbol=$1`, ticker).Scan(&name); err != nil {
			return nil, err
		}
		etf, err := issuerETF(ctx, o, issuer, name)
		if err != nil {
			return nil, err
		}
		body, err := o.KGIPortfolio(ctx, etf.Code, announced)
		if err != nil {
			return nil, err
		}
		return provider.ParseKGIPortfolio(body, ticker)
	case "ezmoney":
		etf, err := issuerETF(ctx, o, issuer, ticker)
		if err != nil {
			return nil, err
		}
		body, err := o.EzmoneyPortfolioOn(ctx, etf.Code, announced)
		if err != nil {
			return nil, err
		}
		return provider.ParseEzmoneyPortfolio(body, ticker)
	case "sinopac":
		body, err := o.SinopacPortfolio(ctx, ticker, announced)
		if err != nil {
			return nil, err
		}
		return provider.ParseSinopacPortfolio(body, ticker)
	case "taishin":
		body, err := o.TaishinPortfolio(ctx, ticker, announced)
		if err != nil {
			return nil, err
		}
		return provider.ParseTaishinPortfolio(body, ticker)
	case "mega":
		etf, err := issuerETF(ctx, o, issuer, ticker)
		if err != nil {
			return nil, err
		}
		session, err := o.MegaSession(ctx)
		if err != nil {
			return nil, err
		}
		body, err := session.Portfolio(ctx, etf.Code, announced)
		if err != nil {
			return nil, err
		}
		return provider.ParseMegaPortfolio(body, ticker)
	}
	return nil, fmt.Errorf("未知的投信 %s", issuer)
}

// etfIssuers are the issuers read: the name patterns of their ETFs and their
// MOPS company code. 元大's portfolio names its fund as MOPS does; the
// others' short names are matched to a MOPS fund of the company by weights.
var etfIssuers = map[string]struct {
	names   []string
	company string
}{
	"yuanta":  {[]string{"元大%"}, "A00005"},
	"cathay":  {[]string{"國泰%", "主動國泰%"}, "A00037"},
	"capital": {[]string{"群益%", "主動群益%"}, "A00016"},
	"uob":     {[]string{"大華%"}, "A00049"},
	"fuhwa":   {[]string{"復華%", "主動復華%"}, "A00022"},
	"nomura":  {[]string{"野村%", "主動野村%"}, "A00032"},
	"kgi":     {[]string{"凱基%", "主動凱基%"}, "A00041"},
	"ezmoney": {[]string{"統一%", "主動統一%"}, "A00009"},
	"sinopac": {[]string{"永豐%", "主動永豐%"}, "A00025"},
	"taishin": {[]string{"台新%", "主動台新%"}, "A00047"},
	"mega":    {[]string{"兆豐%", "主動兆豐%"}, "A00001"},
}

// mopsFund is the MOPS fund of the company at the quarter's end whose
// percentages the portfolio's weights match: at least three stocks in
// common, within 0.05 points on average; of those, the one with the most
// stocks in common, then the closest. Equal-weight funds (兆豐 has several,
// about 2% a stock) all match a few stocks closely.
func mopsFund(ctx context.Context, s *store.Store, quarter time.Time, company string, weights map[string]float64) (string, error) {
	symbols, values := make([]string, 0, len(weights)), make([]float64, 0, len(weights))
	for symbol, w := range weights {
		symbols, values = append(symbols, symbol), append(values, w)
	}
	var fund string
	err := s.DB.QueryRow(ctx, `SELECT e.fund FROM etf_quarter_holdings e JOIN unnest($3::text[],$4::float8[]) p(symbol,weight) USING(symbol)
 WHERE e.quarter_end=$1 AND e.company=$2 GROUP BY e.fund HAVING count(*)>=3 AND avg(abs(e.ratio-p.weight))<=0.05
 ORDER BY count(*) DESC,avg(abs(e.ratio-p.weight)) LIMIT 1`, quarter, company, symbols, values).Scan(&fund)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return fund, err
}

// sitcaFund names the fund of the company's IN2630 report whose positions of
// 1% of net assets and more the portfolio's weights match, for an ETF that
// MOPS's quarterly reports leave out (some ETFs with foreign stocks, and
// funds in the quarter they were launched). IN2630 lists positions of 1%
// and more only: every one of them must be in the portfolio.
func sitcaFund(ctx context.Context, s *store.Store, quarter time.Time, company string, weights map[string]float64) (string, error) {
	symbols, values := make([]string, 0, len(weights)), make([]float64, 0, len(weights))
	for symbol, w := range weights {
		symbols, values = append(symbols, symbol), append(values, w)
	}
	var fund string
	err := s.DB.QueryRow(ctx, `SELECT h.fund FROM sitca_fund_holdings h LEFT JOIN unnest($3::text[],$4::float8[]) p(symbol,weight) USING(symbol)
 WHERE h.quarter_end=$1 AND h.company='A'||right($2,4) AND h.nav_percent>0 GROUP BY h.fund
 HAVING count(*)>=2 AND count(p.symbol)=count(*) AND avg(abs(h.nav_percent-p.weight))<=0.05
 ORDER BY count(*) DESC,avg(abs(h.nav_percent-p.weight)) LIMIT 1`, quarter, company, symbols, values).Scan(&fund)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return fund, err
}

// syncETFIssuerHoldings reads the issuers' ETF portfolios at each quarter's
// end since 2021 Q4, up to ten a call and for 25 seconds at most (it runs in
// the worker's schedule loop), newest quarter first. The portfolio
// announced on the trading day after a quarter's end holds its last close.
// An ETF without domestic stocks is skipped for good; a quarter before an
// ETF's portfolio existed is recorded as having none.
func (w *Worker) syncETFIssuerHoldings(ctx context.Context, now time.Time) error {
	for issuer, def := range etfIssuers {
		if _, err := w.S.DB.Exec(ctx, `INSERT INTO etf_issuer_imports(issuer,ticker,quarter_end)
 SELECT DISTINCT $1,i.symbol,q.quarter_end FROM instruments i CROSS JOIN etf_quarter_imports q
 WHERE i.kind='etf' AND i.name LIKE ANY($2) AND i.delisted_on IS NULL AND q.quarter_end>=$3::date
 AND EXISTS(SELECT 1 FROM calendar c WHERE c.is_open AND c.market='all' AND c.date>q.quarter_end AND c.date<$4::date)
 ON CONFLICT DO NOTHING`, issuer, def.names, etfQuarterEarliest, now.Format(time.DateOnly)); err != nil {
			return err
		}
	}
	official := provider.NewOfficialWithStore(w.S)
	official.HTTP.Timeout = 20 * time.Second
	deadline := time.Now().Add(25 * time.Second)
	for n := 0; n < 10 && time.Now().Before(deadline); n++ {
		var issuer, ticker string
		var quarter, last, announced time.Time
		err := w.S.DB.QueryRow(ctx, `UPDATE etf_issuer_imports SET next_attempt=now()+interval '30 minutes' WHERE (issuer,ticker,quarter_end)=(
  SELECT issuer,ticker,quarter_end FROM etf_issuer_imports WHERE imported_at IS NULL AND next_attempt<=now()
  AND NOT EXISTS(SELECT 1 FROM postclose_days WHERE finished_at IS NULL AND starts_at<=now())
  ORDER BY quarter_end DESC,issuer,ticker LIMIT 1)
 RETURNING issuer,ticker,quarter_end,
  (SELECT max(date) FROM calendar WHERE is_open AND market='all' AND date<=quarter_end),
  (SELECT min(date) FROM calendar WHERE is_open AND market='all' AND date>quarter_end)`).Scan(&issuer, &ticker, &quarter, &last, &announced)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		p, err := issuerPortfolio(ctx, official, issuer, ticker, last, announced)
		if errors.Is(err, errNotIssuerETF) {
			if _, err = w.S.DB.Exec(ctx, `UPDATE etf_issuer_imports SET imported_at=now(),row_count=0,error='不含國內股票' WHERE issuer=$1 AND ticker=$2`, issuer, ticker); err != nil {
				return err
			}
			continue
		}
		if err != nil {
			var cooldown *store.SourceCooldownError
			if errors.As(err, &cooldown) {
				_, saveErr := w.S.DB.Exec(ctx, `UPDATE etf_issuer_imports SET next_attempt=now()+$4::interval WHERE issuer=$1 AND ticker=$2 AND quarter_end=$3`,
					issuer, ticker, quarter, fmt.Sprintf("%d seconds", int(cooldown.RetryAfter.Seconds())+1))
				return errors.Join(err, saveErr)
			}
			_, saveErr := w.S.DB.Exec(ctx, `UPDATE etf_issuer_imports SET error=$4,next_attempt=now()+interval '1 hour' WHERE issuer=$1 AND ticker=$2 AND quarter_end=$3`, issuer, ticker, quarter, err.Error())
			return fmt.Errorf("%s %s %s: %w", issuer, ticker, quarter.Format("2006-01"), errors.Join(err, saveErr))
		}
		switch {
		case p == nil || p.TradeDate != last.Format(time.DateOnly):
			_, err = w.S.DB.Exec(ctx, `UPDATE etf_issuer_imports SET imported_at=now(),row_count=0,error='這一季底沒有投資組合' WHERE issuer=$1 AND ticker=$2 AND quarter_end=$3`, issuer, ticker, quarter)
		case len(p.Shares) == 0:
			// No stocks: the ETF holds none, unless another quarter of it
			// had some (台新's older portfolios can list none).
			_, err = w.S.DB.Exec(ctx, `UPDATE etf_issuer_imports SET imported_at=now(),row_count=0,error='不含國內股票' WHERE issuer=$1 AND ticker=$2
 AND (quarter_end=$3 OR imported_at IS NULL AND NOT EXISTS(SELECT 1 FROM etf_issuer_holdings h WHERE h.issuer=$1 AND h.ticker=$2))`, issuer, ticker, quarter)
		case issuer != "yuanta":
			// A short name: the MOPS fund whose percentages it matches, or,
			// for an ETF MOPS leaves out, the IN2630 fund.
			var fund string
			if fund, err = mopsFund(ctx, w.S, quarter, etfIssuers[issuer].company, p.Weights); err == nil && fund == "" {
				if fund, err = sitcaFund(ctx, w.S, quarter, etfIssuers[issuer].company, p.Weights); err == nil && fund != "" {
					p.Fund = fund
					err = saveETFPortfolio(ctx, w.S, quarter, p)
					break
				}
			}
			if err == nil && fund == "" {
				_, err = w.S.DB.Exec(ctx, `UPDATE etf_issuer_imports SET error='對不到觀測站或投信投顧公會的基金',next_attempt=now()+interval '1 day' WHERE issuer=$1 AND ticker=$2 AND quarter_end=$3`, issuer, ticker, quarter)
				break
			}
			if err == nil {
				p.Fund = fund
				err = saveCompletePortfolio(ctx, w.S, quarter, etfIssuers[issuer].company, p)
			}
		default:
			err = saveCompletePortfolio(ctx, w.S, quarter, etfIssuers[issuer].company, p)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// saveCompletePortfolio saves a portfolio that lists the fund's whole stock
// holdings: one leaving out stocks worth more than 1% of net assets in the
// MOPS quarterly report (台新's older portfolios list only some) is recorded
// as incomplete, and the quarter keeps the estimate from the percentages.
func saveCompletePortfolio(ctx context.Context, s *store.Store, quarter time.Time, company string, p *provider.ETFPortfolio) error {
	symbols := make([]string, 0, len(p.Shares))
	for symbol := range p.Shares {
		symbols = append(symbols, symbol)
	}
	var missing float64
	if err := s.DB.QueryRow(ctx, `SELECT COALESCE(sum(ratio),0)::float8 FROM etf_quarter_holdings WHERE quarter_end=$1 AND company=$2 AND fund=$3 AND symbol<>ALL($4::text[])`,
		quarter, company, p.Fund, symbols).Scan(&missing); err != nil {
		return err
	}
	if missing > 1 {
		_, err := s.DB.Exec(ctx, `UPDATE etf_issuer_imports SET imported_at=now(),row_count=0,error=$4 WHERE issuer=$1 AND ticker=$2 AND quarter_end=$3`,
			p.Issuer, p.Ticker, quarter, fmt.Sprintf("投資組合不完整：少列占淨值 %.2f%% 的股票", missing))
		return err
	}
	return saveETFPortfolio(ctx, s, quarter, p)
}

func saveETFPortfolio(ctx context.Context, s *store.Store, quarter time.Time, p *provider.ETFPortfolio) error {
	revision, err := s.Revision(ctx)
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM etf_issuer_holdings WHERE trade_date=$1 AND issuer=$2 AND ticker=$3`, p.TradeDate, p.Issuer, p.Ticker); err != nil {
			return err
		}
		batch := &pgx.Batch{}
		for symbol, shares := range p.Shares {
			batch.Queue(`INSERT INTO etf_issuer_holdings(trade_date,issuer,ticker,fund,symbol,shares,nav,revision) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
				p.TradeDate, p.Issuer, p.Ticker, p.Fund, symbol, shares, p.NAV, revision)
		}
		if err := tx.SendBatch(ctx, batch).Close(); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE etf_issuer_imports SET imported_at=now(),row_count=$4,error=NULL WHERE issuer=$1 AND ticker=$2 AND quarter_end=$3`, p.Issuer, p.Ticker, quarter, len(p.Shares))
		return err
	})
}
