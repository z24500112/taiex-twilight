package httpapi

import (
	"math"
	"testing"
	"time"

	"twstock/internal/realtime"
)

func TestPineCurrencyRatesUseBoardMidRates(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanExchangeRate','USD','2026-11-26','0','{"currency":"USD","spot_buy":32.8,"spot_sell":32.9,"cash_buy":32.5,"cash_sell":33.2}',1),
		('TaiwanExchangeRate','USD','2026-11-27','0','{"currency":"USD","spot_buy":32.9,"spot_sell":33.0,"cash_buy":32.6,"cash_sell":33.3}',1),
		('TaiwanExchangeRate','JPY','2026-11-26','0','{"currency":"JPY","spot_buy":0.2100,"spot_sell":0.2140,"cash_buy":0.2050,"cash_sell":0.2180}',1),
		('TaiwanExchangeRate','JPY','2026-11-27','0','{"currency":"JPY","spot_buy":0,"spot_sell":0,"cash_buy":0.2060,"cash_sell":0.2200}',1)`)
	query := func(path string, want int) []any {
		t.Helper()
		code, response := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/"+path, nil)
		if code != want {
			t.Fatalf("%s: got %d, want %d: %v", path, code, want, response)
		}
		if code != 200 {
			return nil
		}
		return response["items"].([]any)
	}
	check := func(path string, want ...float64) {
		t.Helper()
		items := query(path, 200)
		if len(items) != len(want) {
			t.Fatalf("%s: %v", path, items)
		}
		for i, value := range want {
			got := items[i].(map[string]any)["value"].(float64)
			if math.Abs(got-value) > 1e-12 {
				t.Fatalf("%s item %d: got %v, want %v", path, i, got, value)
			}
		}
	}
	check("USD?function=currency_rate&field=TWD&end=2026-11-27", 32.85, 32.95)
	check("TWD?function=currency_rate&field=USD&end=2026-11-27", 1/32.85, 1/32.95)
	// The second JPY board has no spot rates, so its cash mid applies.
	check("USD?function=currency_rate&field=JPY&end=2026-11-27", 32.85/0.212, 32.95/0.213)
	check("USD?function=currency_rate&field=TWD&end=2026-11-26", 32.85)
	day, _ := time.ParseInLocation(time.DateOnly, "2026-11-26", realtime.Taipei)
	if got := query("USD?function=currency_rate&field=TWD&end=2026-11-26", 200)[0].(map[string]any)["time"]; got != float64(day.Add(16*time.Hour).UnixMilli()) {
		t.Fatalf("the board rate takes effect after its afternoon close: %v", got)
	}
	query("XAU?function=currency_rate&field=TWD&end=2026-11-27", 422)
}
