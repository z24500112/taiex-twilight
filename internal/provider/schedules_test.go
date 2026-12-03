package provider

import (
	"testing"
	"time"
)

func TestReleaseCatalogTimes(t *testing.T) {
	expected := map[string]string{"TaiwanStockTradingDailyReport": "18:10", "TaiwanStockKBar": "16:00", "TaiwanStockPrice": "17:40", "TaiwanStockPER": "18:10", "TaiwanStockGovernmentBankBuySell": "18:40", "TaiwanStockInstitutionalInvestorsBuySell": "20:10", "TaiwanStockShareholding": "21:10", "TaiwanStockBrokerDailyConcentration": "21:10", "TaiwanStockDayTrading": "21:40", "TaiwanStockMarginMaintenance": "22:40", "TaiwanStockMarketValue": "23:40"}
	for id, want := range expected {
		d, ok := Lookup(id)
		if !ok {
			t.Fatal(id)
		}
		s := Schedule(d)
		if s.Check != want {
			t.Fatal(id, s)
		}
		day := time.Date(2026, 11, 11, 0, 0, 0, 0, time.UTC)
		if s.Due(day).Format("15:04 -0700") != want+" +0800" {
			t.Fatal("timezone", s)
		}
	}
	broker, _ := Lookup("TaiwanStockBrokerDailyConcentration")
	if Schedule(broker).Delay != 0 || Schedule(broker).Published != "" {
		t.Fatal("invented official time")
	}
	saturday := time.Date(2026, 11, 14, 0, 0, 0, 0, time.UTC)
	margin, _ := Lookup("TaiwanStockMarginMaintenance")
	price, _ := Lookup("TaiwanStockPrice")
	if !Schedule(margin).Allowed(saturday, false, false) || Schedule(price).Allowed(saturday, false, false) || Schedule(price).Allowed(saturday, true, true) {
		t.Fatal("Saturday/closure")
	}
}
