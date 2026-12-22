package jobs

import (
	"context"
	"errors"
	"fmt"
	"os"
	"testing"
	"time"

	"twstock/internal/provider"
	"twstock/internal/store"
)

// The day's register: a company with more shares than an int4 holds, one that
// moved from the emerging board, and a later list over an earlier one.
func TestSaveProfiles(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	s := testStore(t)
	ctx := context.Background()
	row := func(symbol, market, date, name string, shares int64) provider.CompanyProfile {
		return provider.CompanyProfile{Symbol: symbol, Market: market, Date: date, Name: name, ParValue: "新台幣 10元", IssuedShares: shares, Details: map[string]string{"chairman": "甲"}}
	}
	save := func(rows ...provider.CompanyProfile) {
		t.Helper()
		if err := saveProfiles(ctx, s, rows); err != nil {
			t.Fatal(err)
		}
	}
	read := func(symbol string) string {
		t.Helper()
		var out string
		if err := s.DB.QueryRow(ctx, `SELECT concat_ws('|',market,data_date,name,issued_shares,founded_on,details->>'chairman') FROM company_profiles WHERE symbol=$1`, symbol).Scan(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	big := row("9001", "twse", "2026-12-21", "示範甲", 25930380458)
	big.FoundedOn = "1987-02-21"
	save(big, row("9002", "emerging", "2026-12-21", "示範乙", 0))
	if got := read("9001"); got != "twse|2026-12-21|示範甲|25930380458|1987-02-21|甲" {
		t.Fatal(got)
	}
	if got := read("9002"); got != "emerging|2026-12-21|示範乙|甲" {
		t.Fatal(got)
	}
	// On both lists of a day, the exchange's stands, in either order.
	save(row("9002", "tpex", "2026-12-21", "示範乙上櫃", 5))
	save(row("9002", "emerging", "2026-12-21", "示範乙", 5))
	if got := read("9002"); got != "tpex|2026-12-21|示範乙上櫃|5|甲" {
		t.Fatal(got)
	}
	save(row("9001", "twse", "2026-12-20", "舊名", 1))
	if got := read("9001"); got != "twse|2026-12-21|示範甲|25930380458|1987-02-21|甲" {
		t.Fatal(got)
	}
	save(row("9001", "twse", "2026-12-22", "新名", 2))
	if got := read("9001"); got != "twse|2026-12-22|新名|2|甲" {
		t.Fatal(got)
	}
}

// One company at a time, the watchlists' first, none while the post-close
// data is due, and what failed is tried again later with its reason.
func TestSyncCompanyBusiness(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	s := testStore(t)
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO company_profiles(symbol,market,data_date,name,business_next) SELECT v,m,'2026-12-21',v,now()-interval '1 minute' FROM (VALUES('9001','twse'),('9002','emerging'),('9003','twse')) x(v,m);
	INSERT INTO instruments(symbol,name,market,kind) VALUES('9003','示範丙','twse','stock');
	INSERT INTO users(username,password_hash,role,status) VALUES('watch','test','member','active');
	INSERT INTO watchlists(user_id,symbol) SELECT id,'9003' FROM users WHERE username='watch'`)
	var asked []string
	var fail error
	old := companyPage
	defer func() { companyPage = old }()
	companyPage = func(_ context.Context, _ *provider.Official, symbol string) ([]byte, error) {
		asked = append(asked, symbol)
		return []byte(`<tr><th>主要經營業務</th><td colspan=3>` + symbol + `的業務。<br>第二行</td></tr>`), fail
	}
	w := &Worker{S: s}
	state := func(symbol string) (text, reason string, wait time.Duration) {
		t.Helper()
		var seconds float64
		if err := s.DB.QueryRow(ctx, `SELECT business,business_error,extract(epoch FROM business_next-now())::double precision FROM company_profiles WHERE symbol=$1`, symbol).Scan(&text, &reason, &seconds); err != nil {
			t.Fatal(err)
		}
		return text, reason, time.Duration(seconds) * time.Second
	}
	near := func(got, want time.Duration) bool { return got > want-time.Minute && got < want+time.Minute }

	exec(`INSERT INTO postclose_days(day,starts_at) VALUES(current_date,now()-interval '1 minute')`)
	if err := w.syncCompanyBusiness(ctx); err != nil || len(asked) != 0 {
		t.Fatal(asked, err)
	}
	exec(`UPDATE postclose_days SET finished_at=now()`)
	if err := w.syncCompanyBusiness(ctx); err != nil {
		t.Fatal(err)
	}
	if text, _, wait := state("9003"); fmt.Sprint(asked) != "[9003]" || text != "9003的業務。\n第二行" || !near(wait, 30*24*time.Hour) {
		t.Fatal(asked, text, wait)
	}
	// A pause of the source is waited out; another failure waits six hours.
	fail = &store.SourceCooldownError{RetryAfter: 10 * time.Minute}
	if err := w.syncCompanyBusiness(ctx); err == nil {
		t.Fatal("no error")
	}
	if text, reason, wait := state("9001"); text != "" || reason != "" || !near(wait, 10*time.Minute) {
		t.Fatal(text, reason, wait)
	}
	fail = errors.New("觀測站回應 500")
	if err := w.syncCompanyBusiness(ctx); err == nil {
		t.Fatal("no error")
	}
	if _, reason, wait := state("9002"); reason != "觀測站回應 500" || !near(wait, 6*time.Hour) {
		t.Fatal(reason, wait)
	}
	if err := w.syncCompanyBusiness(ctx); err != nil || fmt.Sprint(asked) != "[9003 9001 9002]" {
		t.Fatal(asked, err)
	}
}
