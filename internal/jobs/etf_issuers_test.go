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
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('0050','元大台灣50','twse','etf'),('00646','元大S&P500','twse','etf'),('0056','元大高股息','twse','etf'),('006208','富邦台50','twse','etf');
 INSERT INTO calendar(market,date,is_open,source) VALUES('all','2026-06-30',true,'t'),('all','2026-07-01',true,'t'),('all','2026-09-30',true,'t'),('all','2026-10-01',true,'t');
 INSERT INTO etf_quarter_imports(quarter_end) VALUES('2026-06-30'),('2026-09-30')`); err != nil {
		t.Fatal(err)
	}
	asked := []string{}
	old := issuerPortfolio
	t.Cleanup(func() { issuerPortfolio = old })
	issuerPortfolio = func(_ context.Context, _ *provider.Official, issuer, ticker string, day time.Time) (*provider.ETFPortfolio, error) {
		asked = append(asked, ticker+" "+day.Format(time.DateOnly))
		trade := map[string]string{"2026-10-01": "2026-09-30", "2026-07-01": "2026-06-30"}[day.Format(time.DateOnly)]
		switch ticker {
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
	// 0050, 0056 and 00646 of two quarters; 006208 is not 元大's. 00646 is
	// asked once: its other quarter is skipped.
	if shares != 4108296 || rows != 6 || imported != 6 || len(asked) != 5 || asked[0] != "0050 2026-10-01" {
		t.Fatal(shares, rows, imported, asked)
	}
	var message string
	s.DB.QueryRow(ctx, `SELECT error FROM etf_issuer_imports WHERE ticker='0056' AND quarter_end='2026-06-30'`).Scan(&message)
	if message != "這一季底沒有投資組合" {
		t.Fatal(message)
	}
}
