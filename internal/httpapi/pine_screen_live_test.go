package httpapi

import (
	"context"
	"strings"
	"testing"
	"time"

	"twstock/internal/research"
)

// A Pine screen may scan the current trading day from 09:00, on the forming
// daily bar; a closed day has nothing to scan, and other days keep the
// official-data rule.
func TestPineScreenScansTheCurrentTradingDay(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock');
		INSERT INTO prices(symbol,date,open,high,low,close,volume,market,source,revision) VALUES('2330','2026-12-04',1,1,1,1,1,'twse','official',1)`)
	at := func(clock string) time.Time {
		v, err := time.Parse(time.RFC3339, clock)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	if date, err := research.PineScreenDate(ctx, f.app.S, "2026-12-07", at("2026-12-07T10:15:00+08:00")); err != nil || date != "2026-12-07" {
		t.Fatal("trading day in session", date, err)
	}
	if _, err := research.PineScreenDate(ctx, f.app.S, "2026-12-12", at("2026-12-12T10:15:00+08:00")); err == nil || !strings.Contains(err.Error(), "休市") {
		t.Fatal("Saturday", err)
	}
	f.sql(t, `INSERT INTO market_holidays(date,description) VALUES('2026-12-25','test holiday')`)
	if _, err := research.PineScreenDate(ctx, f.app.S, "2026-12-25", at("2026-12-25T10:15:00+08:00")); err == nil {
		t.Fatal("holiday")
	}
	if date, err := research.PineScreenDate(ctx, f.app.S, "2026-12-04", at("2026-12-07T10:15:00+08:00")); err != nil || date != "2026-12-04" {
		t.Fatal("a past day", date, err)
	}
}
