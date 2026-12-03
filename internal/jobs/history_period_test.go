package jobs

import (
	"testing"
	"time"
	"twstock/internal/provider"
)

func TestHistoryPeriodStart(t *testing.T) {
	for _, tc := range []struct{ ds, start, want string }{
		{"TaiwanStockWeekPrice", "2021-11-07", "2021-11-01"},
		{"TaiwanStockWeekPrice", "2021-11-08", "2021-11-08"},
		{"TaiwanStockMonthPrice", "2021-11-07", "2021-11-01"},
		{"TaiwanStockMonthRevenue", "2021-11-07", "2021-11-01"},
		{"TaiwanStockFinancialStatements", "2021-11-07", "2021-09-30"},
		{"TaiwanStockBalanceSheet", "2021-01-01", "2020-12-31"},
		{"TaiwanStockCashFlowsStatement", "2024-03-31", "2024-03-31"},
		{"TaiwanStockPrice", "2021-11-07", "2021-11-07"},
	} {
		d, _ := provider.Lookup(tc.ds)
		start, _ := time.Parse("2006-01-02", tc.start)
		if got := historyPeriodStart(d, start).Format("2006-01-02"); got != tc.want {
			t.Fatalf("%s %s: %s != %s", tc.ds, tc.start, got, tc.want)
		}
	}
}
