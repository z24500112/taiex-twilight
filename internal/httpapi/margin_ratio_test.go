package httpapi

import (
	"fmt"
	"math"
	"strings"
	"testing"
)

// 3324 on 2026-09-24: the 1,750 swing high with 6,969 lots of margin and 205
// of short against the exchanges' 93,076,837 issued shares is 7.49% and
// 0.22%; its paid capital makes it a small cap. Administrators set each
// tier's levels; members only read them.
func TestMarginRatioAPI(t *testing.T) {
	f := recoverySetup(t)
	highs := []int{1500, 1520, 1540, 1560, 1600, 1750, 1700, 1690, 1680, 1650, 1640, 1630}
	values := []string{}
	for i, h := range highs {
		date := fmt.Sprintf("2026-09-%02d", 17+i)
		margin, short := 7000, 150
		if i == 5 {
			margin, short = 6969, 205
		}
		values = append(values, fmt.Sprintf(`('3324','%s',%d,%d,%d,%d,1,'tpex','test',1)`, date, h-50, h, h-60, h-20))
		f.sql(t, fmt.Sprintf(`INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockMarginPurchaseShortSale','3324','%s','x','{"MarginPurchaseTodayBalance":%d,"ShortSaleTodayBalance":%d}',1)`, date, margin, short))
	}
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('3324','雙鴻','tpex','stock'),('0050','元大台灣50','twse','etf');
 INSERT INTO shares(symbol,date,issued,source,revision) VALUES('3324','2026-06-01',93076837,'test',1),('3324','2026-11-04',93661403,'test',1);
 INSERT INTO company_capital(symbol,data_date,market,amount) VALUES('3324','2026-06-30','tpex',930768370);
 INSERT INTO prices(symbol,date,open,high,low,close,volume,market,source,revision) VALUES`+strings.Join(values, ","))
	get := func(path string) map[string]any {
		code, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if code != 200 {
			t.Fatal(code, out)
		}
		return out
	}
	out := get("/indicators/3324/margin-ratio?start=2026-09-17&end=2026-09-28")
	if out["tier"] != "small" || out["tier_name"] != "小型股" || len(out["items"].([]any)) != 12 {
		t.Fatal("tier/items", out)
	}
	h := out["highs"].([]any)
	if len(h) != 1 {
		t.Fatal("highs", h)
	}
	high := h[0].(map[string]any)
	round := func(v any) float64 { return math.Round(v.(float64)*100) / 100 }
	if high["date"] != "2026-09-22" || high["price"] != float64(1750) || round(high["margin_ratio"]) != 7.49 || round(high["short_ratio"]) != 0.22 || high["counted"] != true || high["confirmed_on"] != "2026-09-27" {
		t.Fatal("high", high)
	}
	last := out["items"].([]any)[11].(map[string]any)
	if last["level"] != "danger" || last["average_count"] != float64(1) || round(last["average_high"]) != 7.49 || last["issued_date"] != "2026-06-01" {
		t.Fatal("last day", last)
	}
	// The ETF has no capital to compare with.
	if etf := get("/indicators/0050/margin-ratio?start=2026-09-17&end=2026-09-28"); etf["reason"] == nil || len(etf["items"].([]any)) != 0 {
		t.Fatal("etf", etf)
	}
	// Small caps at 7%/14% with an 8% floor: the 7.49% high no longer counts;
	// the last day (7.52%) is still dangerous.
	levels := get("/admin/margin-ratio-levels")
	if len(levels["tiers"].([]any)) != 4 || levels["tiers"].([]any)[3].(map[string]any)["danger"] != float64(6) {
		t.Fatal("defaults", levels)
	}
	tiers := map[string]any{"large": map[string]any{"danger": 5, "extreme": 10, "floor": 5}, "medium": map[string]any{"danger": 6, "extreme": 12, "floor": 6},
		"mid_small": map[string]any{"danger": 6, "extreme": 12, "floor": 6}, "small": map[string]any{"danger": 7, "extreme": 14, "floor": 8}}
	code, saved := otpHTTP(t, f.client, f.srv.URL, "PUT", "/admin/margin-ratio-levels", map[string]any{"tiers": tiers})
	if code != 200 || saved["tiers"].([]any)[3].(map[string]any)["floor"] != float64(8) {
		t.Fatal(code, saved)
	}
	out = get("/indicators/3324/margin-ratio?start=2026-09-17&end=2026-09-28")
	last = out["items"].([]any)[11].(map[string]any)
	if out["levels"].(map[string]any)["danger"] != float64(7) || last["level"] != "danger" || last["average_high"] != nil || out["highs"].([]any)[0].(map[string]any)["counted"] != false {
		t.Fatal("saved levels not applied", out["levels"], last)
	}
	if f.count(t, `SELECT count(*) FROM member_audit WHERE action='margin_ratio_levels'`) != 1 {
		t.Fatal("no audit")
	}
	for _, bad := range []map[string]any{
		{"tiers": map[string]any{"large": tiers["large"]}},
		{"tiers": map[string]any{"large": map[string]any{"danger": 12, "extreme": 6, "floor": 6}, "medium": tiers["medium"], "mid_small": tiers["mid_small"], "small": tiers["small"]}},
		{"tiers": map[string]any{"large": tiers["large"], "medium": tiers["medium"], "mid_small": tiers["mid_small"], "huge": tiers["small"]}},
	} {
		if code, out := otpHTTP(t, f.client, f.srv.URL, "PUT", "/admin/margin-ratio-levels", bad); code != 400 {
			t.Fatal("accepted", bad, code, out)
		}
	}
	f.sql(t, `UPDATE users SET role='member' WHERE id=$1`, f.uid)
	if code, _ := otpHTTP(t, f.client, f.srv.URL, "PUT", "/admin/margin-ratio-levels", map[string]any{"tiers": tiers}); code != 403 {
		t.Fatal("member saved levels", code)
	}
	if code, _ := otpHTTP(t, f.client, f.srv.URL, "GET", "/admin/margin-ratio-levels", nil); code != 403 {
		t.Fatal("member read the admin levels", code)
	}
	if out := get("/indicators/3324/margin-ratio?start=2026-09-17&end=2026-09-28"); out["levels"].(map[string]any)["danger"] != float64(7) {
		t.Fatal("member reads the stock's levels", out["levels"])
	}
}
