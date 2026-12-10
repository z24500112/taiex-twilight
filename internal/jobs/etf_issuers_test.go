package jobs

import (
	"context"
	"testing"
	"time"

	"twstock/internal/provider"
)

// The issuers' portfolios are read at each quarter's end: the one announced
// on the next trading day; an ETF without domestic stocks is skipped for
// good, a quarter before the ETF existed has none.
func TestSyncETFIssuerHoldings(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('0050','元大台灣50','twse','etf'),('00646','元大S&P500','twse','etf'),('0056','元大高股息','twse','etf'),('006208','富邦台50','twse','etf'),
  ('00878','國泰永續高股息','twse','etf'),('00636','國泰中國A50','twse','etf'),('00982A','主動群益台灣強棒','twse','etf');
 INSERT INTO etf_quarter_holdings(quarter_end,company,fund,symbol,ratio,revision) VALUES
  ('2026-09-30','A00037','國泰台灣高股息傘型證券投資信託基金之台灣ESG永續高股息ETF證券投資信託基金','2891',9.65,1),
  ('2026-09-30','A00037','國泰台灣高股息傘型證券投資信託基金之台灣ESG永續高股息ETF證券投資信託基金','2382',9.14,1),
  ('2026-09-30','A00037','國泰台灣高股息傘型證券投資信託基金之台灣ESG永續高股息ETF證券投資信託基金','2882',6.43,1),
  ('2026-09-30','A00037','國泰台灣科技龍頭ETF證券投資信託基金','2891',1.00,1),('2026-09-30','A00037','國泰台灣科技龍頭ETF證券投資信託基金','2382',5.00,1),
  ('2026-09-30','A00037','國泰台灣科技龍頭ETF證券投資信託基金','2882',2.00,1);
 INSERT INTO calendar(market,date,is_open,source) VALUES('all','2026-06-30',true,'t'),('all','2026-07-01',true,'t'),('all','2026-09-30',true,'t'),('all','2026-10-01',true,'t');
 INSERT INTO etf_quarter_imports(quarter_end) VALUES('2026-06-30'),('2026-09-30')`); err != nil {
		t.Fatal(err)
	}
	asked := []string{}
	old := issuerPortfolio
	t.Cleanup(func() { issuerPortfolio = old })
	issuerPortfolio = func(_ context.Context, _ *provider.Official, issuer, ticker string, last, day time.Time) (*provider.ETFPortfolio, error) {
		asked = append(asked, ticker+" "+day.Format(time.DateOnly))
		trade := map[string]string{"2026-10-01": "2026-09-30", "2026-07-01": "2026-06-30"}[day.Format(time.DateOnly)]
		if trade != last.Format(time.DateOnly) {
			t.Fatal("last trading day", trade, last)
		}
		switch ticker {
		case "00636":
			return nil, errNotIssuerETF
		case "00878":
			// Its weights match the ESG high dividend fund.
			return &provider.ETFPortfolio{Issuer: issuer, Ticker: ticker, Fund: "國泰永續高股息", TradeDate: trade, Shares: map[string]float64{"2891": 922437000, "2382": 1, "2882": 1},
				Weights: map[string]float64{"2891": 9.65, "2382": 9.14, "2882": 6.43}}, nil
		case "00982A":
			return &provider.ETFPortfolio{Issuer: issuer, Ticker: ticker, TradeDate: trade, Shares: map[string]float64{"2330": 1794000}, Weights: map[string]float64{"2330": 8.94}}, nil
		case "00646":
			return &provider.ETFPortfolio{Issuer: issuer, Ticker: ticker, TradeDate: trade, Shares: map[string]float64{}}, nil
		case "0056":
			if trade == "2026-06-30" {
				return nil, nil
			}
		}
		return &provider.ETFPortfolio{Issuer: issuer, Ticker: ticker, Fund: "元大基金", TradeDate: trade, NAV: 1e9, Shares: map[string]float64{"3665": 4108296, "2330": 561122841}}, nil
	}
	w := Worker{S: s}
	if err := w.syncETFIssuerHoldings(ctx, time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC)); err != nil {
		t.Fatal(err)
	}
	var shares float64
	var imported, rows int
	s.DB.QueryRow(ctx, `SELECT shares FROM etf_issuer_holdings WHERE trade_date='2026-09-30' AND ticker='0050' AND symbol='3665'`).Scan(&shares)
	s.DB.QueryRow(ctx, `SELECT count(imported_at),count(*) FROM etf_issuer_imports`).Scan(&imported, &rows)
	// 0050, 0056, 00646, 00878, 00636 and 00982A of two quarters (12);
	// 006208 is not among the issuers. 00646 and 00636 are asked once,
	// 00982A in both quarters (it matches no MOPS fund).
	if shares != 4108296 || rows != 12 || len(asked) != 10 {
		t.Fatal(shares, rows, imported, asked)
	}
	var fund string
	s.DB.QueryRow(ctx, `SELECT fund FROM etf_issuer_holdings WHERE ticker='00878' AND trade_date='2026-09-30'`).Scan(&fund)
	if fund != "國泰台灣高股息傘型證券投資信託基金之台灣ESG永續高股息ETF證券投資信託基金" {
		t.Fatal("00878 fund", fund)
	}
	var skipped int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM etf_issuer_imports WHERE ticker='00636' AND imported_at IS NOT NULL AND error='不含國內股票'`).Scan(&skipped)
	// 00982A matches no MOPS fund (none of 群益's imported): a day later.
	var unmatched string
	s.DB.QueryRow(ctx, `SELECT COALESCE(error,'') FROM etf_issuer_imports WHERE ticker='00982A' AND quarter_end='2026-09-30' AND imported_at IS NULL`).Scan(&unmatched)
	if skipped != 2 || unmatched != "對不到觀測站或投信投顧公會的基金" {
		t.Fatal("skipped", skipped, "unmatched", unmatched)
	}
	var message string
	s.DB.QueryRow(ctx, `SELECT error FROM etf_issuer_imports WHERE ticker='0056' AND quarter_end='2026-06-30'`).Scan(&message)
	if message != "這一季底沒有投資組合" {
		t.Fatal(message)
	}
}

// 野村, 復華, 大華銀, 凱基, 統一, 永豐 and 兆豐's ETFs are read too; a short name is matched to the
// company's MOPS fund by weights.
func TestSyncETFIssuerHoldingsMoreIssuers(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('00935','野村臺灣新科技50','twse','etf'),('00929','復華台灣科技優息','twse','etf'),('00918','大華優利高填息30','twse','etf'),
  ('00915','凱基優選高股息30','twse','etf'),('00939','統一台灣高息動能','twse','etf'),('00888','永豐台灣ESG','twse','etf'),
  ('00921','兆豐龍頭等權重','twse','etf');
 INSERT INTO etf_quarter_holdings(quarter_end,company,fund,symbol,ratio,revision) VALUES
  ('2026-09-30','A00032','野村臺灣創新科技50 ETF證券投資信託基金','2330',23.57,1),('2026-09-30','A00032','野村臺灣創新科技50 ETF證券投資信託基金','2454',17.54,1),
  ('2026-09-30','A00032','野村臺灣創新科技50 ETF證券投資信託基金','2308',5.10,1),('2026-09-30','A00022','復華台灣科技優息ETF證券投資信託基金','2357',3.97,1),
  ('2026-09-30','A00022','復華台灣科技優息ETF證券投資信託基金','2454',3.10,1),('2026-09-30','A00022','復華台灣科技優息ETF證券投資信託基金','2317',2.50,1),
  ('2026-09-30','A00022','復華台灣科技優息ETF證券投資信託基金','2382',2.50,1);
 INSERT INTO calendar(market,date,is_open,source) VALUES('all','2026-09-30',true,'t'),('all','2026-10-01',true,'t');
 INSERT INTO etf_quarter_imports(quarter_end) VALUES('2026-09-30');
 INSERT INTO sitca_fund_holdings(quarter_end,company,fund,symbol,kind,amount,nav_percent,revision) VALUES
  ('2026-09-30','A0025','永豐台灣ESG永續優質ETF基金','2330','國內上市',91200000,9.12,1),('2026-09-30','A0025','永豐台灣ESG永續優質ETF基金','2884','國內上市',50100000,5.01,1),
  ('2026-09-30','A0025','永豐臺灣加權ETF基金','2330','國內上市',91000000,9.10,1)`); err != nil {
		t.Fatal(err)
	}
	asked := map[string]string{}
	old := issuerPortfolio
	t.Cleanup(func() { issuerPortfolio = old })
	issuerPortfolio = func(_ context.Context, _ *provider.Official, issuer, ticker string, last, day time.Time) (*provider.ETFPortfolio, error) {
		asked[ticker] = issuer
		switch ticker {
		case "00935":
			return &provider.ETFPortfolio{Issuer: issuer, Ticker: ticker, TradeDate: "2026-09-30", Shares: map[string]float64{"2330": 5034000, "2454": 1888000, "2308": 1},
				Weights: map[string]float64{"2330": 23.57, "2454": 17.54, "2308": 5.1}}, nil
		case "00929":
			// It leaves out 2382 (2.50% of net assets in MOPS's report).
			return &provider.ETFPortfolio{Issuer: issuer, Ticker: ticker, TradeDate: "2026-09-30", Shares: map[string]float64{"2357": 6445000, "2454": 1, "2317": 1},
				Weights: map[string]float64{"2357": 3.966, "2454": 3.1, "2317": 2.5}}, nil
		case "00888":
			// Not in MOPS's reports: IN2630's fund lists the same two positions of 1% and more.
			return &provider.ETFPortfolio{Issuer: issuer, Ticker: ticker, TradeDate: "2026-09-30", Shares: map[string]float64{"2330": 100000, "2884": 900000, "5880": 10},
				Weights: map[string]float64{"2330": 9.12, "2884": 5.01, "5880": 0.3}}, nil
		}
		// 大華銀's fund is not among the imported MOPS funds here.
		return &provider.ETFPortfolio{Issuer: issuer, Ticker: ticker, TradeDate: "2026-09-30", Shares: map[string]float64{"2887": 299194380},
			Weights: map[string]float64{"2887": 7.87, "2603": 4, "2324": 3}}, nil
	}
	w := Worker{S: s}
	if err := w.syncETFIssuerHoldings(ctx, time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC)); err != nil {
		t.Fatal(err)
	}
	if asked["00935"] != "nomura" || asked["00929"] != "fuhwa" || asked["00918"] != "uob" ||
		asked["00915"] != "kgi" || asked["00939"] != "ezmoney" || asked["00888"] != "sinopac" || asked["00921"] != "mega" {
		t.Fatal(asked)
	}
	var nomura, fuhwa string
	s.DB.QueryRow(ctx, `SELECT fund FROM etf_issuer_holdings WHERE ticker='00935' AND symbol='2330' AND shares=5034000`).Scan(&nomura)
	s.DB.QueryRow(ctx, `SELECT error FROM etf_issuer_imports WHERE ticker='00929' AND imported_at IS NOT NULL AND row_count=0
  AND NOT EXISTS(SELECT 1 FROM etf_issuer_holdings WHERE ticker='00929')`).Scan(&fuhwa)
	var unmatched string
	s.DB.QueryRow(ctx, `SELECT string_agg(DISTINCT COALESCE(error,''),',') FROM etf_issuer_imports WHERE ticker IN('00918','00915','00939') AND imported_at IS NULL`).Scan(&unmatched)
	// 00888 is saved under its IN2630 fund, every stock of its portfolio.
	var sinopac string
	var held int
	s.DB.QueryRow(ctx, `SELECT min(fund),count(*) FROM etf_issuer_holdings WHERE ticker='00888'`).Scan(&sinopac, &held)
	if sinopac != "永豐台灣ESG永續優質ETF基金" || held != 3 {
		t.Fatal("00888", sinopac, held)
	}
	if nomura != "野村臺灣創新科技50 ETF證券投資信託基金" || fuhwa != "投資組合不完整：少列占淨值 2.50% 的股票" || unmatched != "對不到觀測站或投信投顧公會的基金" {
		t.Fatal(nomura, fuhwa, unmatched)
	}
}

// An older quarter listing no stocks (台新's can) is only that quarter's:
// the ETF keeps the quarters it had stocks in.
func TestSyncETFIssuerHoldingsEmptyOlderQuarter(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('00936','台新永續高息中小','twse','etf');
 INSERT INTO etf_quarter_holdings(quarter_end,company,fund,symbol,ratio,revision) VALUES
  ('2026-09-30','A00047','台新臺灣永續高息中小型ETF證券投資信託基金','2451',6.14,1),('2026-09-30','A00047','台新臺灣永續高息中小型ETF證券投資信託基金','3260',5.85,1),
  ('2026-09-30','A00047','台新臺灣永續高息中小型ETF證券投資信託基金','2618',4.00,1);
 INSERT INTO calendar(market,date,is_open,source) VALUES('all','2026-06-30',true,'t'),('all','2026-07-01',true,'t'),('all','2026-09-30',true,'t'),('all','2026-10-01',true,'t');
 INSERT INTO etf_quarter_imports(quarter_end) VALUES('2026-06-30'),('2026-09-30')`); err != nil {
		t.Fatal(err)
	}
	old := issuerPortfolio
	t.Cleanup(func() { issuerPortfolio = old })
	issuerPortfolio = func(_ context.Context, _ *provider.Official, issuer, ticker string, last, day time.Time) (*provider.ETFPortfolio, error) {
		if last.Format(time.DateOnly) == "2026-06-30" {
			return &provider.ETFPortfolio{Issuer: issuer, Ticker: ticker, TradeDate: "2026-06-30", Shares: map[string]float64{}}, nil
		}
		return &provider.ETFPortfolio{Issuer: issuer, Ticker: ticker, TradeDate: "2026-09-30", Shares: map[string]float64{"2451": 879000, "3260": 641000, "2618": 1},
			Weights: map[string]float64{"2451": 6.1378, "3260": 5.8465, "2618": 4}}, nil
	}
	w := Worker{S: s}
	if err := w.syncETFIssuerHoldings(ctx, time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC)); err != nil {
		t.Fatal(err)
	}
	var newest, older int
	var message string
	s.DB.QueryRow(ctx, `SELECT row_count FROM etf_issuer_imports WHERE ticker='00936' AND quarter_end='2026-09-30'`).Scan(&newest)
	s.DB.QueryRow(ctx, `SELECT row_count,error FROM etf_issuer_imports WHERE ticker='00936' AND quarter_end='2026-06-30'`).Scan(&older, &message)
	if newest != 3 || older != 0 || message != "不含國內股票" {
		t.Fatal(newest, older, message)
	}
}

// Among equal-weight funds, the one sharing the most stocks is the
// portfolio's, though another matches its few stocks more closely.
func TestMOPSFundEqualWeights(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	if _, err := s.DB.Exec(ctx, `INSERT INTO etf_quarter_holdings(quarter_end,company,fund,symbol,ratio,revision) VALUES
  ('2026-06-30','A00001','兆豐台灣電子成長高息等權重ETF證券投資信託基金','2303',2.03,1),('2026-06-30','A00001','兆豐台灣電子成長高息等權重ETF證券投資信託基金','2324',1.98,1),
  ('2026-06-30','A00001','兆豐台灣電子成長高息等權重ETF證券投資信託基金','2356',2.04,1),('2026-06-30','A00001','兆豐台灣電子成長高息等權重ETF證券投資信託基金','2382',1.97,1),
  ('2026-06-30','A00001','兆豐台灣電子成長高息等權重ETF證券投資信託基金','3231',2.02,1),
  ('2026-06-30','A00001','兆豐台灣ESG永續高股息等權重ETF證券投資信託基金','2303',2.00,1),('2026-06-30','A00001','兆豐台灣ESG永續高股息等權重ETF證券投資信託基金','2324',2.00,1),
  ('2026-06-30','A00001','兆豐台灣ESG永續高股息等權重ETF證券投資信託基金','2356',2.00,1),('2026-06-30','A00001','兆豐台灣ESG永續高股息等權重ETF證券投資信託基金','2882',2.00,1)`); err != nil {
		t.Fatal(err)
	}
	fund, err := mopsFund(ctx, s, time.Date(2026, 6, 30, 0, 0, 0, 0, time.UTC), "A00001",
		map[string]float64{"2303": 2.00, "2324": 2.00, "2356": 2.00, "2382": 1.98, "3231": 2.03})
	if err != nil || fund != "兆豐台灣電子成長高息等權重ETF證券投資信託基金" {
		t.Fatal(fund, err)
	}
}
