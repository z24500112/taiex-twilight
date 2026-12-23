package httpapi

import (
	"context"
	"math"
	"os"
	"strings"
	"testing"
	"time"

	"twstock/internal/research"
	"twstock/internal/valuation"
)

// The figures stored for screenings are the stock page's own of each day, and
// a screening reads the same ones whether they are stored yet or not.
func TestValuationDays(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	ctx := context.Background()
	companyFixture(t, f)
	db := f.app.S.DB
	if _, err := db.Exec(ctx, `INSERT INTO calendar(date,market,is_open,source) SELECT DISTINCT date,'all',true,'test' FROM prices WHERE symbol='9999' ON CONFLICT DO NOTHING;
	UPDATE prices SET close=50+10*sin(extract(doy FROM date)::float8/58) WHERE symbol='9999'`); err != nil {
		t.Fatal(err)
	}
	near := func(a, b *float64) bool {
		return (a == nil) == (b == nil) && (a == nil || math.Abs(*a-*b) < 1e-12)
	}
	sync := func() {
		t.Helper()
		if err := valuation.Sync(ctx, f.app.S, "2026-12-22", time.Minute); err != nil {
			t.Fatal(err)
		}
	}
	sync()
	var rows, stocks int
	var first, last string
	if err := db.QueryRow(ctx, `SELECT count(*),count(DISTINCT symbol),min(date)::text,max(date)::text FROM valuation_days`).Scan(&rows, &stocks, &first, &last); err != nil {
		t.Fatal(err)
	}
	if stocks != 1 || first != "2024-01-01" || last != "2026-12-21" || rows != 776 {
		t.Fatal(rows, stocks, first, last)
	}
	// A Monday, a Wednesday, a day before the last report and one of 2024.
	for _, day := range []string{"2026-12-21", "2026-12-16", "2026-11-12", "2024-10-09"} {
		inputs, err := valuation.Load(ctx, db, "9999", day)
		if err != nil {
			t.Fatal(err)
		}
		want := inputs.Summarize(valuation.Build(inputs, day))
		var discount, river, growth, target, roe *float64
		if err := db.QueryRow(ctx, `SELECT discount,river,growth,target_change,roe FROM valuation_days WHERE symbol='9999' AND date=$1::date`, day).Scan(&discount, &river, &growth, &target, &roe); err != nil {
			t.Fatal(err)
		}
		if !near(discount, want.Discount) || !near(river, want.River) || !near(growth, want.Growth) || !near(target, want.Target) || !near(roe, want.Return) || (day > "2026" && discount == nil) {
			t.Fatal(day, discount, want.Discount, river, want.River, growth, want.Growth)
		}
	}
	screen := func(symbol, kind, day string) research.Bar {
		t.Helper()
		d := research.DefaultScreen()
		d.Condition = research.Condition{Op: "gte", Left: research.Operand{Field: "valuation_discount"}, Right: research.Operand{Value: 0.}}
		d.Sort = research.Operand{Field: "valuation_river"}
		input, err := research.LoadScreen(ctx, f.app.S, d.Research(), research.Instrument{Symbol: symbol, Kind: kind, Market: "twse"}, day)
		if err != nil {
			t.Fatal(err)
		}
		if len(input.Daily) == 0 {
			t.Fatal("no days")
		}
		return input.Daily[len(input.Daily)-1]
	}
	stored := screen("9999", "stock", "2026-12-16")
	if stored.Values["valuation_discount"] == nil || stored.Values["valuation_river"] == nil || stored.FieldInfo["target_change90"].Status != "missing_data" {
		t.Fatal(stored.Values, stored.FieldInfo["target_change90"])
	}
	// The figures as if the evening's computation had not come yet.
	if _, err := db.Exec(ctx, `DELETE FROM valuation_days; DELETE FROM valuation_day_stocks`); err != nil {
		t.Fatal(err)
	}
	now := screen("9999", "stock", "2026-12-16")
	for _, id := range []string{"valuation_discount", "valuation_river", "valuation_growth", "roe4"} {
		if now.Values[id] != stored.Values[id] {
			t.Fatal(id, now.Values[id], stored.Values[id])
		}
	}
	// Late figures: the last days are computed again once the day's imports end.
	sync()
	if _, err := db.Exec(ctx, `UPDATE prices SET close=40 WHERE symbol='9999' AND date='2026-12-18';
	INSERT INTO postclose_days(day,starts_at,finished_at) VALUES('2026-12-21','2026-12-21 17:40+08',now()) ON CONFLICT(day) DO UPDATE SET finished_at=now()`); err != nil {
		t.Fatal(err)
	}
	sync()
	var closed float64
	if err := db.QueryRow(ctx, `SELECT close FROM valuation_days WHERE symbol='9999' AND date='2026-12-18'`).Scan(&closed); err != nil || closed != 40 {
		t.Fatal(closed, err)
	}
	// A strategy cannot trade on them.
	d := research.DefaultDefinition()
	d.Entry = research.Condition{Op: "gte", Left: research.Operand{Field: "roe4"}, Right: research.Operand{Value: 0.1}}
	if err := d.Validate(); err == nil || !strings.Contains(err.Error(), "模型估算") {
		t.Fatal(err)
	}
}
