package jobs

import (
	"context"
	"encoding/json"
	"testing"
	"time"
	"twstock/internal/provider"
)

func TestBranchDailyAtomicReplacement(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	if _, e := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market) VALUES('3324','雙鴻','tpex')`); e != nil {
		t.Fatal(e)
	}
	d, _ := provider.Lookup("TaiwanStockTradingDailyReport")
	row := func(id string, buy, sell any) map[string]any {
		return map[string]any{"date": "2026-11-11", "stock_id": "3324", "securities_trader_id": id, "securities_trader": "測試", "buy": buy, "sell": sell}
	}
	if e := w.saveExtended(ctx, d, "3324", "2026-11-11", []map[string]any{row("A", 100., 20.), row("A", 50., 0.), row("a", 0., 10.)}); e != nil {
		t.Fatal(e)
	}
	days, e := s.BranchDays(ctx, "3324", "2026-11-11", "2026-11-11")
	if e != nil {
		t.Fatal(e)
	}
	if len(days["2026-11-11"].Branches) != 2 || days["2026-11-11"].Branches[0].Net != 130 {
		t.Fatal(days)
	}
	if e = w.saveExtended(ctx, d, "3324", "2026-11-11", []map[string]any{row("A", 1., 0.), row("a", "bad", 0.)}); e == nil {
		t.Fatal("accepted partial invalid day")
	}
	days, e = s.BranchDays(ctx, "3324", "2026-11-11", "2026-11-11")
	if e != nil || days["2026-11-11"].Branches[0].Net != 130 {
		t.Fatal("lost prior evidence", days, e)
	}
	if e = w.saveExtended(ctx, d, "3324", "2026-11-11", []map[string]any{row("A", 2., 0.)}); e != nil {
		t.Fatal(e)
	}
	days, e = s.BranchDays(ctx, "3324", "2026-11-11", "2026-11-11")
	if e != nil || len(days["2026-11-11"].Branches) != 1 {
		t.Fatal("stale branch", days, e)
	}
}
func TestTrackedBranchScheduleScopeAndDue(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	_, e := s.DB.Exec(ctx, `INSERT INTO users(username,password_hash,role,status) VALUES('admin','test','admin','active'),('member','test','member','active');
 INSERT INTO instruments(symbol,name,market) VALUES('3324','雙鴻','tpex'),('2330','台積電','twse'),('0050','測試','twse');
 INSERT INTO watchlists(user_id,symbol) SELECT id,'3324' FROM users WHERE username='admin';
 INSERT INTO watchlists(user_id,symbol) SELECT id,'0050' FROM users WHERE username='member';
 INSERT INTO research_interest(user_id,symbol) SELECT id,'2330' FROM users WHERE username='admin';
 INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,true,'test' FROM generate_series('2026-09-01'::date,'2026-11-11','1 day')d WHERE extract(isodow from d)<6;
 UPDATE settings SET value='"2026-11-11"' WHERE key='dataset-release-epoch';`)
	if e != nil {
		t.Fatal(e)
	}
	loc, _ := time.LoadLocation("Asia/Taipei")
	at := func(clock string) time.Time {
		v, _ := time.ParseInLocation("2006-01-02 15:04", "2026-11-11 "+clock, loc)
		return v
	}
	// Research tracking clock is controlled as well.
	if _, e = s.DB.Exec(ctx, "UPDATE research_interest SET viewed_at=$1", at("17:00")); e != nil {
		t.Fatal(e)
	}
	if e = w.scheduleReleases(ctx, at("18:09")); e != nil {
		t.Fatal(e)
	}
	var count int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs WHERE params->>'purpose'='tracked-branches'`).Scan(&count)
	if count != 0 {
		t.Fatal("early release")
	}
	if e = w.scheduleReleases(ctx, at("18:10")); e != nil {
		t.Fatal(e)
	}
	var symbols []string
	if e = s.DB.QueryRow(ctx, `SELECT ARRAY(SELECT jsonb_array_elements_text(params->'symbols')) FROM jobs WHERE params->>'purpose'='tracked-branches'`).Scan(&symbols); e != nil {
		t.Fatal(e)
	}
	if len(symbols) != 2 || symbols[0] != "2330" || symbols[1] != "3324" {
		t.Fatal("scope", symbols)
	}
	var j job
	var params []byte
	if e = s.DB.QueryRow(ctx, `SELECT id,params FROM jobs WHERE params->>'purpose'='tracked-branches'`).Scan(&j.ID, &params); e != nil {
		t.Fatal(e)
	}
	if e = json.Unmarshal(params, &j.Params); e != nil {
		t.Fatal(e)
	}
	if e = s.DB.QueryRow(ctx, `SELECT count(DISTINCT date) FROM calendar WHERE is_open AND date BETWEEN $1 AND $2`, j.Params.Start, j.Params.End).Scan(&count); e != nil || count != 30 {
		t.Fatal("tracked branches must cover the full 30-session window", count, e)
	}
	// Existing old days are retained; refresh five recent sessions and fetch
	// only the ten missing sessions needed to extend a 20-day history to 30.
	if _, e = s.DB.Exec(ctx, `INSERT INTO broker_branch_days(symbol,date,row_count,revision)
 SELECT symbol,date,1,1 FROM instruments CROSS JOIN (SELECT date FROM calendar WHERE is_open ORDER BY date DESC LIMIT 20)d WHERE symbol IN ('2330','3324');
 UPDATE jobs SET state='running' WHERE params->>'purpose'='tracked-branches'`); e != nil {
		t.Fatal(e)
	}
	if e = w.prepareDatasets(ctx, j); e != nil {
		t.Fatal(e)
	}
	if e = s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items WHERE job_id=$1`, j.ID).Scan(&count); e != nil || count != 30 {
		t.Fatal("expected 2 symbols x (10 missing + 5 refresh) sessions", count, e)
	}
	if e = w.scheduleReleases(ctx, at("18:11")); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs WHERE params->>'purpose'='tracked-branches'`).Scan(&count)
	if count != 1 {
		t.Fatal("duplicate release")
	}
}

func TestFullBranchResponseSharedAcrossJobs(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s} // No provider/vault: a second upstream request cannot succeed.
	_, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market) VALUES('3324','雙鴻','tpex')`)
	if err != nil {
		t.Fatal(err)
	}
	id, err := s.Queue(ctx, "datasets", Params{Datasets: []string{"TaiwanStockTradingDailyReport"}, Symbols: []string{"3324"}, Start: "2026-11-11", End: "2026-11-11"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.DB.Exec(ctx, `UPDATE jobs SET state='running',total=1 WHERE id=$1`, id)
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.DB.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,'3324','TaiwanStockTradingDailyReport','2026-11-11','2026-11-11')`, id)
	if err != nil {
		t.Fatal(err)
	}
	d, _ := provider.Lookup("TaiwanStockTradingDailyReport")
	if err = w.saveExtended(ctx, d, "3324", "2026-11-11", []map[string]any{{"stock_id": "3324", "date": "2026-11-11", "securities_trader_id": "A", "buy": 100., "sell": 20.}}); err != nil {
		t.Fatal(err)
	}
	j := job{ID: id, Kind: "datasets"}
	it, err := w.claimItem(ctx, j)
	if err != nil {
		t.Fatal(err)
	}
	if err = w.downloadItem(ctx, j, it); err != nil {
		t.Fatal(err)
	}
	var state string
	if err = s.DB.QueryRow(ctx, `SELECT state FROM job_items WHERE id=$1`, it.ID).Scan(&state); err != nil || state != "fetched" {
		t.Fatal(state, err)
	}
}
