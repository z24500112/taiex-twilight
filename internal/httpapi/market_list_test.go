package httpapi

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSortByMarketColumnKeepsMissingValuesLast(t *testing.T) {
	row := func(symbol string, value any) map[string]any {
		return map[string]any{"symbol": symbol, "market_columns": map[string]any{"large_holder_change400": value}}
	}
	items := []map[string]any{row("2330", 0.5), row("1101", nil), row("2317", -1.2), {"symbol": "0050"}, row("6488", 0.5)}
	order := func() string {
		symbols := make([]string, len(items))
		for i, item := range items {
			symbols[i] = item["symbol"].(string)
		}
		return strings.Join(symbols, ",")
	}
	sortByMarketColumn(items, "large_holder_change400", true)
	if got := order(); got != "2330,6488,2317,0050,1101" {
		t.Fatalf("descending %s", got)
	}
	sortByMarketColumn(items, "large_holder_change400", false)
	if got := order(); got != "2317,2330,6488,0050,1101" {
		t.Fatalf("ascending %s", got)
	}
}

func TestMarketListSortParameters(t *testing.T) {
	s := &Server{}
	list := func(query string) (marketListRequest, string) {
		r := httptest.NewRequest("GET", "/api/v1/instruments?date=2026-12-04&rule_id=1&"+query, nil)
		r = r.WithContext(context.WithValue(r.Context(), identityKey, identity{ID: 1, Role: "member", Status: "active"}))
		return s.marketList(r, true)
	}
	for query, want := range map[string]string{
		"sort=close&sort_dir=asc":  "ORDER BY close ASC NULLS LAST,symbol LIMIT $10",
		"sort=trust5":              "ORDER BY (metrics->>'e')::float8 DESC NULLS LAST,symbol LIMIT $10",
		"sort=main5&sort_dir=desc": "ORDER BY (metrics->>'g')::float8 DESC NULLS LAST,symbol LIMIT $10",
		"sort=ft1":                 "ORDER BY ft_ratio1 DESC NULLS LAST,symbol LIMIT $10",
		"sort=ft20&sort_dir=asc":   "ORDER BY ft_ratio20 ASC NULLS LAST,symbol LIMIT $10",
		"sort=holder1000":          "ORDER BY symbol LIMIT NULLIF($10::bigint,$10::bigint)",
	} {
		m, msg := list(query)
		if msg != "" || !strings.Contains(m.sql, want) {
			t.Fatalf("%s: %q %s", query, msg, m.sql[len(m.sql)-120:])
		}
	}
	if m, _ := list("sort=foreign5&sort_dir=asc"); m.columnSort != "foreign_whole_capital5" || m.descending {
		t.Fatalf("foreign column sort %+v", m.columnSort)
	}
	for _, query := range []string{"sort=volume", "sort=close&sort_dir=up", "sort_dir=sideways"} {
		if _, msg := list(query); msg == "" {
			t.Fatalf("%s accepted", query)
		}
	}
}

func TestMarketExportColumnsShowTheListsValues(t *testing.T) {
	item := map[string]any{"symbol": "2330", "name": "台積電", "market": "twse", "kind": "stock", "close": 1450.0, "change": -5.0,
		"metrics":        map[string]any{"e": 0.0012, "g": -0.0003},
		"market_columns": map[string]any{"foreign_whole_capital5": 0.011, "large_holder_change400": -0.05, "large_holder_change1000": 0.87},
		"list_signal":    "launch", "direction": "bearish"}
	got := map[string]any{}
	for _, c := range marketExportColumns("2026-12-04") {
		got[c.key] = c.value(item)
	}
	near := func(key string, want float64) {
		if v, ok := got[key].(float64); !ok || v-want > 1e-12 || want-v > 1e-12 {
			t.Fatalf("%s = %v, want %v", key, got[key], want)
		}
	}
	near("trust5", 0.12)
	near("main5", -0.03)
	near("foreign5", 1.1)
	near("holder400", -0.05)
	near("holder1000", 0.87)
	if got["signal"] != "閃電發動點" || got["direction"] != "偏空" || got["date"] != "2026-12-04" || got["market"] != "twse" {
		t.Fatalf("labels %v", got)
	}
	if got["percent_direction"] != "資料不足" {
		t.Fatalf("percent direction without its metrics %v", got["percent_direction"])
	}
	item["kind"] = "etf"
	for _, c := range marketExportColumns("") {
		if c.key == "market" && c.value(item) != "ETF" {
			t.Fatal("an ETF is listed as ETF")
		}
	}
}
