package provider

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

// Run against the saved Postman simulation, never against a real provider.
func TestPostmanSimulation(t *testing.T) {
	base := os.Getenv("FINMIND_SIMULATION_URL")
	if base == "" {
		t.Skip("start postman/simulations/finmind-local and set FINMIND_SIMULATION_URL")
	}
	u, e := url.Parse(base)
	if e != nil || (u.Hostname() != "127.0.0.1" && u.Hostname() != "localhost") {
		t.Fatal("simulation must be loopback")
	}
	client := func(token string) *Client {
		c := New(token)
		c.BaseURL = strings.TrimSuffix(base, "/") + "/api/v4/data"
		// Fresh connections make the deliberate socket interruption observable,
		// rather than hidden by net/http's retry of an idle reused connection.
		transport := http.DefaultTransport.(*http.Transport).Clone()
		transport.DisableKeepAlives = true
		c.HTTP.Transport = transport
		return c
	}
	ctx := context.Background()
	for _, tc := range []struct{ token, kind string }{{"invalid-test-token", "auth"}, {"permission-test-token", "subscription"}, {"quota-test-token", "quota"}, {"profile-test-token", "profile_required"}, {"malformed-test-token", "format"}, {"timeout-test-token", "network"}} {
		t.Run(tc.kind, func(t *testing.T) {
			c := client(tc.token)
			c.HTTP.Timeout = 100 * time.Millisecond
			_, err := c.Fetch(ctx, "TaiwanStockPrice", "0050", "2026-11-04", "2026-11-04")
			var pe *Error
			if !errors.As(err, &pe) || pe.Kind != tc.kind {
				t.Fatalf("%v", err)
			}
		})
	}
	c := client("synthetic-test-token")
	for _, id := range []string{"TaiwanStockKBar", "TaiwanStockTradingDailyReport", "TaiwanStockTradingDailyReportSecIdAgg"} {
		d, _ := Lookup(id)
		rows, err := c.Dataset(ctx, d, "0050", "2026-11-04", "2026-11-04", "9a00")
		if err != nil || len(rows) != 1 || S(rows[0], "stock_id") != "0050" {
			t.Fatal(id, rows, err)
		}
	}
	rows, err := c.Request(ctx, "taiwan_stock_tick_snapshot", url.Values{"data_id": {"0050"}})
	if err != nil || len(rows) != 1 || *N(rows[0], "high") != 150 {
		t.Fatal(rows, err)
	}
	rows, err = c.Fetch(ctx, "TaiwanStockPrice", "EMPTY", "2026-11-04", "")
	if err != nil || len(rows) != 0 {
		t.Fatal("empty is not failure", err)
	}
	interrupted := client("interrupted-test-token")
	if _, err = interrupted.Fetch(ctx, "TaiwanStockPrice", "0050", "2026-11-04", ""); err == nil {
		t.Fatal("interruption missing")
	}
	if rows, err = interrupted.Fetch(ctx, "TaiwanStockPrice", "0050", "2026-11-04", ""); err != nil || len(rows) != 1 {
		t.Fatal("retry did not recover", err)
	}
	t.Setenv("FINMIND_USAGE_URL", strings.TrimSuffix(base, "/")+"/v2/user_info")
	usage, err := c.Usage(ctx)
	if err != nil || usage["limit"] != float64(6000) {
		t.Fatal(usage, err)
	}
}
