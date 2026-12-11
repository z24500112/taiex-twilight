package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"
	"twstock/internal/analysis"
)

func (s *Server) ownershipRange(w http.ResponseWriter, r *http.Request, months int) (string, string, bool) {
	end := r.URL.Query().Get("end")
	if end == "" {
		end, _, _ = s.selection(r.Context(), r)
	}
	if !analysis.ValidDate(end) {
		fail(w, 400, "截止日期格式錯誤")
		return "", "", false
	}
	t, _ := time.Parse("2006-01-02", end)
	start := r.URL.Query().Get("start")
	if start == "" {
		start = t.AddDate(0, -months, 0).Format("2006-01-02")
		if months == 12 {
			start = t.AddDate(0, 0, -363).Format("2006-01-02")
		}
	}
	if !analysis.ValidDate(start) || start > end {
		fail(w, 400, "起訖日期格式錯誤")
		return "", "", false
	}
	return start, end, true
}

// ownership serves the holdings table. Its share count (總張數) is the total of
// the latest weekly TDCC holder table (集保戶股權分散表) dated within three
// weeks before the day: the 籌碼K線 app uses that total (rounded to 100 lots),
// and it carries convertible-bond conversions weeks before the exchanges'
// issued count does. The exchanges' count is the fallback. The app itself shows
// the table of the week before the latest one (on 2026-12-09 the 11/27 table:
// 6182 641,700, 3324 93,800), rounded to 100 lots; items carry that count and
// the table against it in app_issued and app.
func (s *Server) ownership(w http.ResponseWriter, r *http.Request) {
	start, end, ok := s.ownershipRange(w, r, 3)
	if !ok {
		return
	}
	symbol := r.PathValue("symbol")
	revision := s.S.CurrentRevision(r.Context())
	s.cached(w, r, fmt.Sprintf("ownership:%s:%s:%s:%d", symbol, start, end, revision), func() (any, error) {
		days, kind, e := s.ownershipDays(r.Context(), symbol, start, end)
		if e != nil {
			return nil, e
		}
		if e = s.ownershipDirectors(r.Context(), symbol, days); e != nil {
			return nil, e
		}
		items := []analysis.OwnershipPoint{}
		for _, p := range analysis.DeriveOwnership(days, kind) {
			if p.Date >= start {
				items = append(items, p)
			}
		}
		events, e := s.S.JSON(r.Context(), `SELECT to_jsonb(t) FROM(SELECT dataset,date,payload FROM dataset_records WHERE symbol=$1 AND date BETWEEN $2::date-interval '45 days' AND $3::date AND dataset IN ('TaiwanStockCapitalReductionReferencePrice','TaiwanStockSplitPrice','TaiwanStockDividendResult','TaiwanStockParValueChange') ORDER BY date)t`, symbol, start, end)
		if e != nil {
			return nil, e
		}
		return map[string]any{"items": items, "events": events, "symbol": symbol, "start": start, "end": end, "algorithm": analysis.OwnershipVersion, "data_version": revision, "unit": "張；比例以小數傳輸", "source": "官方持股／信用餘額及整理後法人資料", "note": "持股餘額與買賣超並非相同指標；股數事件可能造成非交易餘額變動。外資含外資自營，自營商合併自行買賣與避險。投信、自營商持股與其他為推算值。"}, nil
	})
}
// ownershipDays reads each business day's holdings figures from 20 days
// before start to end, with the investment trusts' and dealers' estimated
// holdings, and the stock's kind.
func (s *Server) ownershipDays(ctx context.Context, symbol, start, end string) ([]analysis.OwnershipDay, string, error) {
	var kind string
	if e := s.S.DB.QueryRow(ctx, "SELECT kind FROM instruments WHERE symbol=$1", symbol).Scan(&kind); e != nil {
		return nil, "", e
	}
	rows, e := s.S.JSON(ctx, `WITH calendar_days AS(SELECT DISTINCT date FROM calendar WHERE is_open AND market IN ('all',(SELECT market FROM instruments WHERE symbol=$1)) AND date<=$3::date
 UNION SELECT date FROM prices WHERE symbol=$1 AND date<=$3::date), bound AS(SELECT min(date) d FROM(SELECT date FROM calendar_days WHERE date<$2::date ORDER BY date DESC LIMIT 20)x),
 dates AS(SELECT date FROM calendar_days WHERE date>=COALESCE((SELECT d FROM bound),$2::date)),
 records AS(SELECT DISTINCT ON(dataset,date) dataset,date,payload,revision FROM (SELECT dataset,date,payload,revision,fetched_at FROM dataset_records WHERE symbol=$1 UNION ALL SELECT 'TaiwanStockShareholding',r.date,p.payload,r.revision,r.fetched_at FROM raw_data r CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.payload)='array' THEN r.payload ELSE '[]'::jsonb END)p(payload) WHERE r.source='finmind' AND r.dataset='shares' AND r.symbol=$1)all_records WHERE dataset IN ('TaiwanStockShareholding','TaiwanStockMarginPurchaseShortSale') AND date BETWEEN COALESCE((SELECT d FROM bound),$2::date) AND $3::date ORDER BY dataset,date,fetched_at DESC,revision DESC)
 SELECT jsonb_build_object('date',d.date,'foreign',(f.payload->>'ForeignInvestmentShares')::numeric/1000,
 'foreign_published_ratio',(f.payload->>'ForeignInvestmentSharesRatio')::numeric/100,'foreign_published_shares',(f.payload->>'NumberOfSharesIssued')::numeric,
 'margin',(m.payload->>'MarginPurchaseTodayBalance')::numeric,'short',(m.payload->>'ShortSaleTodayBalance')::numeric,
 'margin_buy',(m.payload->>'MarginPurchaseBuy')::numeric,'margin_sell',(m.payload->>'MarginPurchaseSell')::numeric,
 'margin_cash_repayment',(m.payload->>'MarginPurchaseCashRepayment')::numeric,'margin_yesterday',(m.payload->>'MarginPurchaseYesterdayBalance')::numeric,
 'margin_limit',(m.payload->>'MarginPurchaseLimit')::numeric,
 'foreign_net',(i.foreign_buy-i.foreign_sell)/1000.0,'trust_net',(i.trust_buy-i.trust_sell)/1000.0,'dealer_net',(i.dealer_buy-i.dealer_sell)/1000.0,
 'issued',COALESCE(td.issued,sh.issued),'shares_date',COALESCE(td.date::text,sh.date::text,''),'shares_source',COALESCE(td.source,sh.source,''),
 'app_issued',COALESCE(ta.issued,round(COALESCE(td.issued,sh.issued)/100000)*100000),'app_shares_date',COALESCE(ta.date::text,td.date::text,sh.date::text,''),
 'revision',greatest(COALESCE(f.revision,0),COALESCE(m.revision,0),COALESCE(i.revision,0),COALESCE(sh.revision,0),COALESCE(td.revision,0)))
 FROM dates d LEFT JOIN records f ON f.dataset='TaiwanStockShareholding' AND f.date=d.date LEFT JOIN records m ON m.dataset='TaiwanStockMarginPurchaseShortSale' AND m.date=d.date
 LEFT JOIN institutional i ON i.symbol=$1 AND i.date=d.date
 LEFT JOIN LATERAL(SELECT date,(payload->>'unit')::numeric issued,'集保戶股權分散表合計股數'::text source,revision FROM dataset_records
  WHERE dataset='TaiwanStockHoldingSharesPer' AND symbol=$1 AND date<=d.date AND date>d.date-21 AND payload->>'HoldingSharesLevel'='total' ORDER BY date DESC,revision DESC LIMIT 1)td ON true
 LEFT JOIN LATERAL(SELECT date,round((payload->>'unit')::numeric/100000)*100000 issued FROM dataset_records
  WHERE dataset='TaiwanStockHoldingSharesPer' AND symbol=$1 AND date<=d.date-7 AND date>d.date-28 AND payload->>'HoldingSharesLevel'='total' ORDER BY date DESC,revision DESC LIMIT 1)ta ON true
 LEFT JOIN LATERAL(SELECT * FROM shares WHERE symbol=$1 AND date<=d.date ORDER BY date DESC LIMIT 1)sh ON true ORDER BY d.date`, symbol, start, end)
	if e != nil {
		return nil, "", e
	}
	b, _ := json.Marshal(rows)
	var days []analysis.OwnershipDay
	if e = json.Unmarshal(b, &days); e != nil {
		return nil, "", e
	}
	if e = s.ownershipHoldings(ctx, symbol, end, days); e != nil {
		return nil, "", e
	}
	return days, kind, nil
}

func (s *Server) holders(w http.ResponseWriter, r *http.Request) {
	start, end, ok := s.ownershipRange(w, r, 12)
	if !ok {
		return
	}
	symbol := r.PathValue("symbol")
	revision := s.S.CurrentRevision(r.Context())
	s.cached(w, r, fmt.Sprintf("holders:%s:%s:%s:%d", symbol, start, end, revision), func() (any, error) {
		rows, e := s.S.JSON(r.Context(), `SELECT payload||jsonb_build_object('revision',revision) FROM dataset_records WHERE dataset='TaiwanStockHoldingSharesPer' AND symbol=$1 AND date BETWEEN $2::date-interval '14 days' AND $3::date ORDER BY date,record_key`, symbol, start, end)
		if e != nil {
			return nil, e
		}
		b, _ := json.Marshal(rows)
		var raw []analysis.HolderRow
		if e = json.Unmarshal(b, &raw); e != nil {
			return nil, e
		}
		items := []analysis.HolderWeek{}
		for _, p := range analysis.DeriveHolders(raw) {
			if p.Date >= start {
				items = append(items, p)
			}
		}
		return map[string]any{"items": items, "symbol": symbol, "start": start, "end": end, "algorithm": "tdcc-raw-units-v1", "data_version": revision, "source": "集保持股分級統計", "publication_verified": false, "note": "400張以上採400,001股起；1,000張以上採1,000,001股起。以同週集保總股數為分母，不包含總計或差異調整列；僅供研究，未驗證歷史發布時間。"}, nil
	})
}

// ownershipHoldings estimates each day's investment trust and dealer holdings
// from every day of the stock's institutional trading up to end. The trust
// estimate restarts from the funds' quarterly holdings report of each quarter
// that every fund company's report is in for and that lists the stock: the
// reported market value at the close of the quarter's last trading day.
func (s *Server) ownershipHoldings(ctx context.Context, symbol, end string, days []analysis.OwnershipDay) error {
	// The dealers' running sum starts at the exchange's dealer tables
	// (dealer_history, from 2004-12-17) where they precede the
	// institutional history (2012-05-02): a stock listed long before then,
	// such as 2330, holds what the dealers kept from those years.
	rows, err := s.S.DB.Query(ctx, `SELECT date::text,(trust_buy-trust_sell)/1000.0,(dealer_buy-dealer_sell)/1000.0 FROM institutional WHERE symbol=$1 AND date<=$2::date
 UNION ALL SELECT date::text,NULL,(dealer_buy-dealer_sell)/1000.0 FROM dealer_history
 WHERE symbol=$1 AND date<=$2::date AND date<COALESCE((SELECT min(date) FROM institutional WHERE symbol=$1),'infinity') ORDER BY 1`, symbol, end)
	if err != nil {
		return err
	}
	var flows []analysis.FlowDay
	for rows.Next() {
		var f analysis.FlowDay
		if err = rows.Scan(&f.Date, &f.Trust, &f.Dealer); err != nil {
			rows.Close()
			return err
		}
		flows = append(flows, f)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	if len(flows) == 0 {
		return nil
	}
	// Each complete quarter's base: the funds' IN2630 amounts, and apart from
	// them the same plus the ETFs' smaller positions from MOPS's quarterly
	// holdings. A MOPS fund is priced with the net assets of the IN2630 fund
	// of the same company whose reported percentages it matches (within 0.02
	// points): amount / percent of its positions of 1% and more. A third base
	// takes the ETFs whose issuers publish their portfolios by share instead:
	// a portfolio named after a MOPS fund replaces that fund's IN2630 amount
	// and smaller positions, one named after an IN2630 fund (an ETF MOPS
	// leaves out) that fund's amount.
	rows, err = s.S.DB.Query(ctx, `WITH complete AS(SELECT quarter_end FROM sitca_imports GROUP BY quarter_end HAVING bool_and(imported_at IS NOT NULL)),
 m AS(SELECT e.quarter_end,e.company,e.fund,e.symbol,e.ratio FROM etf_quarter_holdings e JOIN complete USING(quarter_end)
  WHERE e.quarter_end<=$2::date AND (e.quarter_end,e.company,e.fund) IN (SELECT quarter_end,company,fund FROM etf_quarter_holdings WHERE symbol=$1)),
 pairs AS(SELECT m.quarter_end,m.company mc,m.fund mf,s.company sc,s.fund sf,avg(abs(s.nav_percent-m.ratio)) err,count(*) n,sum(s.amount)/sum(s.nav_percent)*100 nav
  FROM m JOIN sitca_fund_holdings s ON s.quarter_end=m.quarter_end AND s.company='A'||right(m.company,4) AND s.symbol=m.symbol AND s.nav_percent>0 GROUP BY 1,2,3,4,5),
 best AS(SELECT DISTINCT ON(quarter_end,mc,mf) * FROM pairs WHERE err<=0.02 ORDER BY quarter_end,mc,mf,err,n DESC),
 extra_f AS(SELECT m.quarter_end,m.fund,m.ratio/100*b.nav amount FROM m JOIN best b ON b.quarter_end=m.quarter_end AND b.mc=m.company AND b.mf=m.fund
  WHERE m.symbol=$1 AND NOT EXISTS(SELECT 1 FROM sitca_fund_holdings s WHERE s.quarter_end=m.quarter_end AND s.company=b.sc AND s.fund=b.sf AND s.symbol=$1)),
 extra AS(SELECT quarter_end,sum(amount) amount FROM extra_f GROUP BY 1),
 covered AS(SELECT b.quarter_end,b.mf,b.sc,b.sf,h.shares FROM best b JOIN etf_issuer_holdings h ON h.fund=b.mf AND h.symbol=$1
  AND h.trade_date=(SELECT max(date) FROM calendar WHERE is_open AND market='all' AND date<=b.quarter_end)
  UNION ALL SELECT c.quarter_end,NULL,x.company,h.fund,h.shares FROM complete c JOIN etf_issuer_holdings h ON h.symbol=$1
  AND h.trade_date=(SELECT max(date) FROM calendar WHERE is_open AND market='all' AND date<=c.quarter_end)
  CROSS JOIN LATERAL(SELECT company FROM sitca_fund_holdings x WHERE x.quarter_end=c.quarter_end AND x.fund=h.fund LIMIT 1)x WHERE c.quarter_end<=$2::date),
 swap AS(SELECT c.quarter_end,sum(c.shares) shares,
  sum(COALESCE((SELECT sum(s.amount) FROM sitca_fund_holdings s WHERE s.quarter_end=c.quarter_end AND s.company=c.sc AND s.fund=c.sf AND s.symbol=$1),0)) sitca,
  sum(COALESCE((SELECT sum(x.amount) FROM extra_f x WHERE x.quarter_end=c.quarter_end AND x.fund=c.mf),0)) extra FROM covered c GROUP BY 1),
 reported AS(SELECT h.quarter_end,sum(h.amount) amount FROM sitca_fund_holdings h JOIN complete c USING(quarter_end) WHERE h.symbol=$1 AND h.quarter_end<=$2::date GROUP BY 1),
 amounts AS(SELECT quarter_end,sum(r) reported,sum(r)+sum(x) etf FROM(SELECT quarter_end,amount r,0 x FROM reported UNION ALL SELECT quarter_end,0,amount FROM extra)a GROUP BY 1)
 SELECT a.quarter_end::text,p.date::text,(a.reported/p.close/1000)::float8,(a.etf/p.close/1000)::float8,
  ((a.etf-COALESCE(w.sitca,0)-COALESCE(w.extra,0))/p.close/1000+COALESCE(w.shares,0)/1000)::float8,a.reported>0 FROM amounts a LEFT JOIN swap w USING(quarter_end)
 CROSS JOIN LATERAL(SELECT date,close FROM prices WHERE symbol=$1 AND date<=a.quarter_end AND close>0 ORDER BY date DESC LIMIT 1)p ORDER BY p.date`, symbol, end)
	if err != nil {
		return err
	}
	var anchors, etfAnchors, issuerAnchors []analysis.TrustAnchor
	for rows.Next() {
		var a analysis.TrustAnchor
		var etf, issuer float64
		var reported bool
		if err = rows.Scan(&a.Quarter, &a.Date, &a.Lots, &etf, &issuer, &reported); err != nil {
			rows.Close()
			return err
		}
		if reported {
			anchors = append(anchors, a)
		}
		a.Lots = etf
		etfAnchors = append(etfAnchors, a)
		a.Lots = issuer
		issuerAnchors = append(issuerAnchors, a)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	etfHeld := analysis.EstimateHoldings(flows, etfAnchors)
	issuerHeld := analysis.EstimateHoldings(flows, issuerAnchors)
	held := analysis.EstimateHoldings(flows, anchors)
	for i := range days {
		if h, ok := held[days[i].Date]; ok {
			days[i].TrustHoldSITCA, days[i].DealerHold = h.Trust, h.Dealer
		}
		if h, ok := etfHeld[days[i].Date]; ok {
			days[i].TrustHold, days[i].TrustBase = h.Trust, h.TrustBase
		}
		if h, ok := issuerHeld[days[i].Date]; ok {
			days[i].TrustHoldIssuer = h.Trust
		}
		days[i].HoldSince = flows[0].Date
	}
	return nil
}

// ownershipDirectors gives each day the directors' and supervisors' shares of
// the latest monthly insider report whose month ended by the day: the report
// states the holdings at the month's end. A report more than four months old
// is not used.
func (s *Server) ownershipDirectors(ctx context.Context, symbol string, days []analysis.OwnershipDay) error {
	if len(days) == 0 {
		return nil
	}
	first, _ := time.Parse(time.DateOnly, days[0].Date)
	rows, err := s.S.DB.Query(ctx, `SELECT DISTINCT ON(date) date::text,payload->'lines',COALESCE(payload->>'published_on',''),COALESCE((payload->>'published_estimated')::boolean,false)
 FROM dataset_records WHERE dataset='MOPSInsiderHoldings' AND symbol=$1 AND record_key='holdings' AND date BETWEEN $2::date AND $3::date ORDER BY date,revision DESC`,
		symbol, first.AddDate(0, -5, 0).Format(time.DateOnly), days[len(days)-1].Date)
	if err != nil {
		return err
	}
	type report struct {
		month, published string
		estimated        bool
		lots             float64
	}
	var reports []report
	for rows.Next() {
		var r report
		var lines []analysis.InsiderLine
		if err = rows.Scan(&r.month, &lines, &r.published, &r.estimated); err != nil {
			rows.Close()
			return err
		}
		// Whole lots, odd shares dropped, as the 籌碼K線 app shows them.
		r.lots = float64(analysis.DirectorShares(lines) / 1000)
		reports = append(reports, r)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	for i := range days {
		day, _ := time.Parse(time.DateOnly, days[i].Date)
		oldest := day.AddDate(0, -4, 0).Format(time.DateOnly)
		for j := len(reports) - 1; j >= 0; j-- {
			r := reports[j]
			if r.month > days[i].Date {
				continue
			}
			if r.month >= oldest {
				lots := r.lots
				days[i].Directors, days[i].DirectorsMonth, days[i].DirectorsPublished, days[i].DirectorsEstimated = &lots, r.month[:7], r.published, r.estimated
			}
			break
		}
	}
	return nil
}
