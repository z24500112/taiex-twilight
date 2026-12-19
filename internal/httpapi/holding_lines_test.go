package httpapi

import (
	"fmt"
	"math"
	"testing"
)

// The daily K's 庫存 lines: 3324 on 2026-11-06 as the 籌碼K線 app shows it —
// foreign holdings 38,007.747 lots (40.83%), the trusts' and dealers'
// estimates, and the dealers' own trading and hedging.
func TestHoldingLines(t *testing.T) {
	f := recoverySetup(t)
	call := func(path string, want int) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if code != want {
			t.Fatalf("%s: %d %v", path, code, out)
		}
		return out
	}
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('3324','雙鴻','tpex','stock')`)
	f.sql(t, `INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d::date,true,'test' FROM generate_series('2026-10-01'::date,'2026-11-06'::date,interval '1 day') d WHERE extract(isodow FROM d)<6`)
	f.sql(t, `INSERT INTO shares(symbol,date,issued,source,revision) VALUES('3324','2026-05-15',93076837,'test',1)`)
	// The dealers bought 100 lots on 11/02 and sold 61.694 on 11/06; the
	// trusts bought 70.835 on 11/06.
	f.sql(t, `INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision) VALUES
 ('3324','2026-11-02',0,0,0,0,100000,0,'test',1),('3324','2026-11-06',397672,146026,70835,0,14060,75754,'test',1)`)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
 ('TaiwanStockShareholding','3324','2026-11-06','0','{"ForeignInvestmentShares":38007747,"ForeignInvestmentSharesRatio":40.83,"NumberOfSharesIssued":93076837}',1),
 ('TaiwanStockInstitutionalInvestorsBuySell','3324','2026-11-06','0','{"name":"Dealer_Hedging","buy":7060,"sell":45435}',1),
 ('TaiwanStockInstitutionalInvestorsBuySell','3324','2026-11-06','1','{"name":"Dealer_self","buy":7000,"sell":30319}',1),
 ('TaiwanStockInstitutionalInvestorsBuySell','3324','2026-11-06','3','{"name":"Foreign_Investor","buy":397672,"sell":146026}',1)`)

	out := call("/indicators/3324/holding-lines?start=2026-11-02&end=2026-11-06", 200)
	items := out["items"].([]any)
	if len(items) != 5 || items[0].(map[string]any)["date"] != "2026-11-02" {
		t.Fatal(items)
	}
	last := items[4].(map[string]any)
	num := func(k string) float64 {
		v, ok := last[k].(float64)
		if !ok {
			t.Fatalf("%s: %v", k, last[k])
		}
		return math.Round(v*1000) / 1000
	}
	if last["date"] != "2026-11-06" || num("foreign") != 38007.747 || math.Abs(last["foreign_ratio"].(float64)-0.4083) > 1e-9 || num("trust") != 70.835 ||
		num("dealer") != 38.306 || num("dealer_self") != -23319 || num("dealer_hedge") != -38375 || num("dealer_net") != -61694 || num("issued") != 93076837 {
		t.Fatal(fmt.Sprint(last))
	}
	// In whole lots, buys and sells each floored first: 14 − 75, own 7 − 30, hedging 7 − 45.
	if num("dealer_net_lots") != -61000 || num("dealer_self_lots") != -23000 || num("dealer_hedge_lots") != -38000 {
		t.Fatal(fmt.Sprint(last))
	}
	if first := items[0].(map[string]any); first["dealer_net_lots"].(float64) != 100000 || first["dealer_self_lots"] != nil {
		t.Fatal(first)
	}
	// A day without a foreign holdings report has no foreign line point.
	if first := items[0].(map[string]any); first["foreign"] != nil || first["dealer"].(float64) != 100 {
		t.Fatal(first)
	}
	call("/indicators/3324/holding-lines?start=2026-11-07&end=2026-11-06", 400)
}
