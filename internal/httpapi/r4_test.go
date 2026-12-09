package httpapi

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/xuri/excelize/v2"
	"twstock/internal/r4"
	"twstock/internal/r4/r4test"
)

func TestR4ReadingFollowsTheChosenDate(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `UPDATE users SET role='member' WHERE id=$1`, f.uid)
	get := func(path string) (int, map[string]any) {
		return otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
	}
	// Before the import there is nothing to show.
	status, body := get("/market-data/r4")
	if status != 200 || body["reading"] != nil || body["pending"] != nil {
		t.Fatal(status, body)
	}
	for _, d := range []string{"2026-12-01", "2026-12-03", "2026-12-04"} {
		f.sql(t, `INSERT INTO r4_daily(date,payload,engine) VALUES($1::date,jsonb_build_object('asOf',$1::text),'test')`, d)
	}
	f.sql(t, `INSERT INTO r4_runs(date,missing,reason,attempts,next_attempt) VALUES('2026-12-07',ARRAY['marketCap','margin'],'必要資料未齊',3,now())`)
	asOf := func(b map[string]any) any {
		if r, ok := b["reading"].(map[string]any); ok {
			return r["asOf"]
		}
		return nil
	}
	for _, c := range []struct {
		query, asOf, pending string
	}{
		{"", "2026-12-04", "2026-12-07"},       // latest, with the day after it still waiting
		{"?date=2026-12-03", "2026-12-03", ""}, // the day itself
		{"?date=2026-12-02", "2026-12-01", ""}, // a day without a reading falls back to the earlier one
		{"?date=2026-11-30", "", ""},           // before the first reading
		{"?date=2026-12-08", "2026-12-04", "2026-12-07"},
		{"?date=2026-12-05", "2026-12-04", ""}, // the waiting day is after the chosen date
	} {
		status, body = get("/market-data/r4" + c.query)
		if status != 200 {
			t.Fatal(c.query, status, body)
		}
		if got := asOf(body); (c.asOf == "" && got != nil) || (c.asOf != "" && got != c.asOf) {
			t.Errorf("%s: reading of %v, want %q", c.query, got, c.asOf)
		}
		p, _ := body["pending"].(map[string]any)
		if (c.pending == "") != (p == nil) || (p != nil && p["date"] != c.pending) {
			t.Errorf("%s: pending %v, want %q", c.query, p, c.pending)
		}
		if p != nil && len(p["missing"].([]any)) != 2 {
			t.Errorf("%s: missing %v", c.query, p["missing"])
		}
		if body["first_date"] != "2026-12-01" || body["latest_date"] != "2026-12-04" {
			t.Errorf("%s: range %v..%v", c.query, body["first_date"], body["latest_date"])
		}
	}
	if status, _ = get("/market-data/r4?date=2026-13-01"); status != 400 {
		t.Fatalf("invalid date answered %d", status)
	}
}

// r4TestRows is a complete daily history from 2017 into 2018, long enough
// for every window and a few evaluated days.
func r4TestRows() []r4.Row {
	var rows []r4.Row
	close, otc := int64(900000), int64(14000)
	long, short := int64(60000), int64(40000)
	i := 0
	for d := time.Date(2017, 1, 2, 0, 0, 0, 0, time.UTC); d.Before(time.Date(2018, 3, 1, 0, 0, 0, 0, time.UTC)); d = d.AddDate(0, 0, 1) {
		if d.Weekday() == time.Saturday || d.Weekday() == time.Sunday {
			continue
		}
		i++
		close += int64((i%7 - 3) * 900)
		otc += int64((i%5 - 2) * 10)
		long, short = long+int64(i%3*100), short+int64(i%4*80)
		c, o := float64(close)/100, float64(otc)/100
		m, cap := 1300+float64(i%9), 260000+float64(i%11)
		l, s, cash := long, short, int64((i%13-6)*1e9)
		rows = append(rows, r4.Row{Date: d.Format("2006-01-02"), Open: c, High: float64(close+1000) / 100, Low: float64(close-1000) / 100, Close: c,
			LongOI: &l, ShortOI: &s, CashNTD: &cash, MarginYi: &m, MarketCapYi: &cap, OTC: &o})
	}
	return rows
}

func TestR4ExportDownloadsTheWorkbook(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `UPDATE users SET role='member' WHERE id=$1`, f.uid)
	ctx := context.Background()
	get := func(path string) (*http.Response, []byte) {
		t.Helper()
		resp, e := f.client.client.Get(f.srv.URL + "/api/v1" + path)
		if e != nil {
			t.Fatal(e)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp, b
	}
	if resp, _ := get("/market-data/r4/export"); resp.StatusCode != 404 {
		t.Fatalf("export before any reading: %d", resp.StatusCode)
	}
	rows := r4TestRows()
	for _, row := range rows {
		f.sql(t, `INSERT INTO r4_inputs(date,row,origin) VALUES($1,$2,'handoff')`, row.Date, row)
	}
	repo := r4.Repo{DB: f.app.S.DB}
	if _, e := repo.Publish(ctx, ""); e != nil {
		t.Fatal(e)
	}
	if resp, body := get("/market-data/r4/export"); resp.StatusCode != 409 || !strings.Contains(string(body), "範本") {
		t.Fatalf("export without a template: %d %s", resp.StatusCode, body)
	}
	template, e := r4test.Template()
	if e != nil {
		t.Fatal(e)
	}
	if _, e = repo.SaveWorkbook(ctx, template); e != nil {
		t.Fatal(e)
	}
	// A holiday asks for the trading day before it.
	resp, body := get("/market-data/r4/export?date=2018-02-04")
	if resp.StatusCode != 200 {
		t.Fatalf("export: %d %s", resp.StatusCode, body)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.Contains(ct, "spreadsheetml") {
		t.Errorf("content type %s", ct)
	}
	if cd := resp.Header.Get("Content-Disposition"); !strings.Contains(cd, "R4_20180202.xlsx") || !strings.Contains(cd, "UTF-8''") {
		t.Errorf("content disposition %s", cd)
	}
	book, e := excelize.OpenReader(bytes.NewReader(body), excelize.Options{RawCellValue: true})
	if e != nil {
		t.Fatal(e)
	}
	sheet, _ := book.GetRows("每日總指標")
	lastDate, _ := book.GetCellValue("每日總指標", fmt.Sprintf("A%d", len(sheet)))
	if serial, _ := strconv.ParseFloat(lastDate, 64); time.Date(1899, 12, 30, 0, 0, 0, 0, time.UTC).AddDate(0, 0, int(serial)).Format("2006-01-02") != "2018-02-02" {
		t.Errorf("the workbook ends on serial %s", lastDate)
	}
	// The same request is served again without rebuilding.
	again, body2 := get("/market-data/r4/export?date=2018-02-02")
	if again.StatusCode != 200 || !bytes.Equal(body, body2) {
		t.Error("the second download differs")
	}
	if resp, _ := get("/market-data/r4/export?date=2018-13-01"); resp.StatusCode != 400 {
		t.Errorf("an invalid date answered %d", resp.StatusCode)
	}
}
