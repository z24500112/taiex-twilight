package jobs

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"twstock/internal/security"
	"twstock/internal/store"
)

// A limit-locked day prints no official bar for the minutes nobody traded.
// Without intraday snapshots, only the exchange tape shows those minutes were
// quiet; otherwise the 5/15-minute candles holding them lose their volume.
// Synthetic source responses only.
func TestMinuteDownloadFetchesTheTapeForQuietMinutes(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	vault, e := security.OpenVault(filepath.Join(t.TempDir(), "master.key"))
	if e != nil {
		t.Fatal(e)
	}
	encrypted, _ := vault.Encrypt("test-token")
	if _, e = s.DB.Exec(ctx, `UPDATE providers SET encrypted_token=$1,enabled=true,sponsor_verified=true,paid_enabled=true,requests_per_hour=6000,official_limit=6000`, encrypted); e != nil {
		t.Fatal(e)
	}
	day := "2026-11-24"
	// 1303 is quiet at 10:45 and 11:06; 2002's tape disagrees with its file;
	// 2330 traded every minute; 0050 is an ETF, quiet like 1303: its tape
	// counts lots too.
	quiet := map[string]bool{"10:45": true, "11:06": true}
	if _, e = s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('1303','quiet','twse','stock'),('2002','disagrees','twse','stock'),('2330','busy','twse','stock'),('0050','etf','twse','etf')`); e != nil {
		t.Fatal(e)
	}
	if _, e = s.DB.Exec(ctx, `INSERT INTO prices(symbol,date,volume,market,source,revision) SELECT symbol,$1::date,1000000,'twse','official',1 FROM instruments`, day); e != nil {
		t.Fatal(e)
	}
	var mu sync.Mutex
	requests := map[string]int{}
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		symbol, dataset, day := q.Get("data_id"), q.Get("dataset"), day
		if asked := q.Get("start_date"); asked != "" {
			day = asked
		}
		mu.Lock()
		requests[dataset+" "+symbol]++
		mu.Unlock()
		rows := []map[string]any{}
		for m := 9 * 60; m <= 13*60+30; m++ {
			clock := fmt.Sprintf("%02d:%02d", m/60, m%60)
			if (m > 13*60+24 && m < 13*60+30) || (symbol != "2330" && quiet[clock]) {
				continue
			}
			lots := 2
			if dataset == "TaiwanStockPriceTick" {
				if symbol == "2002" && clock == "12:00" {
					lots = 3
				}
				// Two trades in the minute.
				rows = append(rows, map[string]any{"date": day, "stock_id": symbol, "Time": clock + ":01.250", "volume": 1, "deal_price": 249},
					map[string]any{"date": day, "stock_id": symbol, "Time": clock + ":40", "volume": lots - 1, "deal_price": 249})
				continue
			}
			rows = append(rows, map[string]any{"date": day, "minute": clock + ":00", "stock_id": symbol, "open": 249, "high": 249, "low": 249, "close": 249, "volume": lots})
		}
		rw.Header().Set("Content-Type", "application/json")
		json.NewEncoder(rw).Encode(map[string]any{"status": 200, "msg": "success", "data": rows})
	}))
	defer srv.Close()
	t.Setenv("FINMIND_BASE_URL", srv.URL+"/api/v4/data")

	p := Params{Purpose: "minute-history", Start: day, End: day, Symbols: []string{"1303", "2002", "2330", "0050"}, Datasets: []string{"TaiwanStockKBar"}}
	id, e := s.Queue(ctx, "datasets", p, nil)
	if e != nil {
		t.Fatal(e)
	}
	s.DB.Exec(ctx, `UPDATE jobs SET state='running',checkpoint='{"prepared":true}' WHERE id=$1`, id)
	for _, symbol := range p.Symbols {
		s.DB.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,$2,'TaiwanStockKBar',$3,$3)`, id, symbol, day)
	}
	w := Worker{S: s, Vault: vault}
	j := job{ID: id, Kind: "datasets", Params: p}
	for range p.Symbols {
		it, e := w.claimItem(ctx, j)
		if e != nil {
			t.Fatal(e)
		}
		if e = w.downloadItem(ctx, j, it); e != nil {
			t.Fatal(it.Symbol, e)
		}
	}
	status := func(symbol string) (string, bool) {
		var state string
		var again bool
		if e := s.DB.QueryRow(ctx, `SELECT status,next_check IS NOT NULL FROM minute_evidence_checks WHERE symbol=$1 AND date=$2`, symbol, day).Scan(&state, &again); e != nil {
			t.Fatal(symbol, e)
		}
		return state, again
	}
	verifiedTo := func(symbol string) string {
		var until *time.Time
		s.DB.QueryRow(ctx, `SELECT stock_continuous_verified_until($1,$2::date)`, symbol, day).Scan(&until)
		if until == nil {
			return ""
		}
		return until.In(time.FixedZone("Taipei", 8*3600)).Format("15:04")
	}
	if state, again := status("1303"); state != "verified" || again || verifiedTo("1303") != "13:25" {
		t.Fatal("quiet minutes left unknown", state, again, verifiedTo("1303"))
	}
	if state, again := status("2002"); state != "mismatch" || !again || verifiedTo("2002") != "" {
		t.Fatal("a disagreeing tape certified quiet minutes", state, again, verifiedTo("2002"))
	}
	if state, _ := status("2330"); state != "not_needed" {
		t.Fatal("busy day", state)
	}
	if state, again := status("0050"); state != "verified" || again || verifiedTo("0050") != "13:25" {
		t.Fatal("ETF", state, again, verifiedTo("0050"))
	}
	for _, symbol := range []string{"1303", "2002", "0050"} {
		if requests["TaiwanStockKBar "+symbol] != 1 || requests["TaiwanStockPriceTick "+symbol] != 1 {
			t.Fatal("requests", requests)
		}
	}
	if requests["TaiwanStockPriceTick 2330"] != 0 {
		t.Fatal("fetched a tape nothing needed", requests)
	}

	// A file saved before the check existed is found by the sweep, once.
	if _, e = s.DB.Exec(ctx, `DELETE FROM minute_evidence_checks WHERE symbol='1303'; DELETE FROM finmind_minute_ticks WHERE symbol='1303'`); e != nil {
		t.Fatal(e)
	}
	if verifiedTo("1303") != "" {
		t.Fatal("verified without evidence")
	}
	n, e := w.sweepMinuteEvidence(ctx)
	if e != nil || n != 1 {
		t.Fatal("sweep", n, e)
	}
	if state, _ := status("1303"); state != "verified" || requests["TaiwanStockPriceTick 1303"] != 2 {
		t.Fatal("sweep did not certify", state, requests)
	}
	if n, e = w.sweepMinuteEvidence(ctx); e != nil || n != 0 {
		t.Fatal("sweep repeated finished checks", n, e)
	}
	// The disagreeing tape is looked at again once its week has passed.
	s.DB.Exec(ctx, `UPDATE minute_evidence_checks SET next_check=now()-interval '1 second' WHERE symbol='2002'`)
	if n, e = w.sweepMinuteEvidence(ctx); e != nil || n != 1 || requests["TaiwanStockPriceTick 2002"] != 2 {
		t.Fatal("mismatch was not rechecked", n, e, requests)
	}

	// Today's file, checked before the day's prices, waits for them within
	// the evening (not a day), and the sweep takes it once they are in.
	today := store.TaipeiNow().Format(time.DateOnly)
	if _, e = s.DB.Exec(ctx, `INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision)
 SELECT symbol,$2::date,minute+($2::date-date)*interval '1 day',session,open,high,low,close,volume,revision FROM official_minutes WHERE symbol='1303' AND date=$1::date`, day, today); e != nil {
		t.Fatal(e)
	}
	if _, e = s.DB.Exec(ctx, `INSERT INTO official_minute_days(symbol,date,row_count,revision) SELECT symbol,$2::date,row_count,revision FROM official_minute_days WHERE symbol='1303' AND date=$1::date`, day, today); e != nil {
		t.Fatal(e)
	}
	if state, e := w.checkMinuteEvidence(ctx, nil, "1303", today); e != nil || state != "waiting_prices" {
		t.Fatal("before the prices", state, e)
	}
	var soon bool
	s.DB.QueryRow(ctx, `SELECT next_check BETWEEN now() AND now()+interval '1 hour' FROM minute_evidence_checks WHERE symbol='1303' AND date=$1::date`, today).Scan(&soon)
	if !soon {
		t.Fatal("waiting for the prices takes a day")
	}
	if n, e = w.sweepMinuteEvidence(ctx); e != nil || n != 0 {
		t.Fatal("swept before its next check", n, e)
	}
	if _, e = s.DB.Exec(ctx, `INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES('1303',$1::date,1000000,'twse','official',1)`, today); e != nil {
		t.Fatal(e)
	}
	if _, e = s.DB.Exec(ctx, `UPDATE minute_evidence_checks SET next_check=now()-interval '1 second' WHERE symbol='1303' AND date=$1::date`, today); e != nil {
		t.Fatal(e)
	}
	if n, e = w.sweepMinuteEvidence(ctx); e != nil || n != 1 {
		t.Fatal("today's priced file was not swept", n, e)
	}
	var state string
	s.DB.QueryRow(ctx, `SELECT status FROM minute_evidence_checks WHERE symbol='1303' AND date=$1::date`, today).Scan(&state)
	if state != "verified" || requests["TaiwanStockPriceTick 1303"] != 3 {
		t.Fatal("today's quiet minutes", state, requests)
	}
}

// The minute history shares the FinMind budget with the download lane: it
// waits while a daily import there is ready, but not behind another long
// historical queue.
func TestMinuteHistoryYieldsToDailyImports(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	p := Params{Purpose: "minute-history", Start: "2026-01-05", End: "2026-01-05", Symbols: []string{"1303"}, Datasets: []string{"TaiwanStockKBar"}}
	id, e := s.Queue(ctx, "datasets", p, nil)
	if e != nil {
		t.Fatal(e)
	}
	run := func() (string, string) {
		t.Helper()
		if _, e := s.DB.Exec(ctx, `UPDATE jobs SET state='running',checkpoint='{"prepared":true}' WHERE id=$1`, id); e != nil {
			t.Fatal(e)
		}
		if e := w.downloadBatch(ctx, job{ID: id, Kind: "datasets", Params: p, Prepared: true}); e != nil {
			t.Fatal(e)
		}
		var state, message string
		s.DB.QueryRow(ctx, `SELECT state,message FROM jobs WHERE id=$1`, id).Scan(&state, &message)
		return state, message
	}
	if _, e = s.Queue(ctx, "datasets", Params{Purpose: "chip-history", Start: "2021-10-04", End: "2021-10-31", Datasets: []string{"TaiwanStockTradingDailyReport"}}, nil); e != nil {
		t.Fatal(e)
	}
	if state, message := run(); state == "waiting" {
		t.Fatal("waited behind the chip history", message)
	}
	if _, e = s.DB.Exec(ctx, `INSERT INTO jobs(kind,params,state,next_run) VALUES('daily','{}','queued',now())`); e != nil {
		t.Fatal(e)
	}
	if state, message := run(); state != "waiting" || message != "讓出來源額度給每日匯入，稍後續抓分鐘歷史" {
		t.Fatal("did not yield to the daily import", state, message)
	}
}

// The 2026 minute history goes first (user, 2026-12-09): old chip history
// waits while a minute-history job is ready, recent chip history does not,
// and neither waits once the minute history has nothing ready.
func TestOldChipHistoryYieldsToMinuteHistory(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	old := Params{Purpose: "chip-history", Start: "2021-10-04", End: "2021-10-31", Datasets: []string{"TaiwanStockTradingDailyReport"}}
	recent := Params{Purpose: "chip-history", Start: time.Now().AddDate(0, 0, -7).Format("2006-01-02"), End: time.Now().AddDate(0, 0, -1).Format("2006-01-02"), Datasets: []string{"TaiwanStockTradingDailyReport"}}
	run := func(p Params) (string, string) {
		t.Helper()
		id, e := s.Queue(ctx, "datasets", p, nil)
		if e != nil {
			t.Fatal(e)
		}
		if _, e := s.DB.Exec(ctx, `UPDATE jobs SET state='running',checkpoint='{"prepared":true}' WHERE id=$1`, id); e != nil {
			t.Fatal(e)
		}
		if e := w.downloadBatch(ctx, job{ID: id, Kind: "datasets", Params: p, Prepared: true}); e != nil {
			t.Fatal(e)
		}
		var state, message string
		s.DB.QueryRow(ctx, `SELECT state,message FROM jobs WHERE id=$1`, id).Scan(&state, &message)
		return state, message
	}
	minute, e := s.Queue(ctx, "datasets", Params{Purpose: "minute-history", Start: "2026-11-02", End: "2026-11-30", Symbols: []string{"2330"}, Datasets: []string{"TaiwanStockKBar"}}, nil)
	if e != nil {
		t.Fatal(e)
	}
	if state, message := run(old); state != "waiting" || message != "讓出來源額度給 2026 分鐘歷史回補，稍後續抓籌碼歷史" {
		t.Fatal("old chip history did not yield", state, message)
	}
	if state, message := run(recent); state == "waiting" {
		t.Fatal("recent chip history yielded", message)
	}
	// The minute history waits for its own budget turn later: nothing ready.
	s.DB.Exec(ctx, `UPDATE jobs SET state='waiting',next_run=now()+interval '5 minutes' WHERE id=$1`, minute)
	if state, message := run(old); state == "waiting" {
		t.Fatal("yielded to a minute history that is not ready", message)
	}
	s.DB.Exec(ctx, `UPDATE jobs SET state='completed' WHERE id=$1`, minute)
	if state, message := run(old); state == "waiting" {
		t.Fatal("yielded after the minute history finished", message)
	}
}

// The minute K before 2026 goes last (user, 2026-12-16: 「先補完籌碼歷史」):
// it waits while chip history or the 2026 minute history is pending, and the
// chip history does not yield to it.
func TestMinuteArchiveWaitsForChipAndMinuteHistory(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	run := func(p Params) (int64, string, string) {
		t.Helper()
		id, e := s.Queue(ctx, "datasets", p, nil)
		if e != nil {
			t.Fatal(e)
		}
		if _, e := s.DB.Exec(ctx, `UPDATE jobs SET state='running',checkpoint='{"prepared":true}' WHERE id=$1`, id); e != nil {
			t.Fatal(e)
		}
		if e := w.downloadBatch(ctx, job{ID: id, Kind: "datasets", Params: p, Prepared: true}); e != nil {
			t.Fatal(e)
		}
		var state, message string
		s.DB.QueryRow(ctx, `SELECT state,message FROM jobs WHERE id=$1`, id).Scan(&state, &message)
		return id, state, message
	}
	archive := Params{Purpose: minuteArchivePurpose, Start: "2025-12-01", End: "2025-12-31", Symbols: []string{"2330"}, Datasets: []string{"TaiwanStockKBar"}}
	chip := Params{Purpose: "chip-history", Start: "2021-10-04", End: "2021-10-31", Datasets: []string{"TaiwanStockTradingDailyReport"}}
	minute, e := s.Queue(ctx, "datasets", Params{Purpose: "minute-history", Start: "2026-01-01", End: "2026-01-31", Symbols: []string{"2330"}, Datasets: []string{"TaiwanStockKBar"}}, nil)
	if e != nil {
		t.Fatal(e)
	}
	wait := "等待籌碼歷史與 2026 分鐘 K 回補完成後，再補 2025 年以前分鐘 K"
	if _, state, message := run(archive); state != "waiting" || message != wait {
		t.Fatal("archive ran before the 2026 minute history", state, message)
	}
	s.DB.Exec(ctx, `UPDATE jobs SET state='completed' WHERE id=$1`, minute)
	chipID, state, message := run(chip)
	if state == "waiting" {
		t.Fatal("chip history yielded to the archive", message)
	}
	s.DB.Exec(ctx, `UPDATE jobs SET state='waiting',next_run=now()+interval '1 hour' WHERE id=$1`, chipID)
	if _, state, message := run(archive); state != "waiting" || message != wait {
		t.Fatal("archive ran before the chip history", state, message)
	}
	s.DB.Exec(ctx, `UPDATE jobs SET state='completed' WHERE id=$1`, chipID)
	if _, state, message := run(archive); state == "waiting" && message == wait {
		t.Fatal("archive still waits with nothing pending")
	}
}

// A volatile close extends the call auction to 13:33 (1519 on 2026-07-31,
// 5274 on 2026-11-04, 6223 on 2026-01-30), and the tape then trades at 13:33.
func TestListedTapeKeepsAnExtendedClose(t *testing.T) {
	row := func(clock string) map[string]any {
		return map[string]any{"date": "2026-07-31", "stock_id": "1519", "Time": clock, "volume": 3}
	}
	ticks, err := listedRegularTicks([]map[string]any{row("13:24:59"), row("13:33:00"), row("14:30:00")}, "1519", "2026-07-31")
	if err != nil {
		t.Fatal(err)
	}
	minutes := ticks[store.TickSlice{TradingDay: "2026-07-31", Session: "regular"}]
	if len(minutes) != 2 || minutes["202607311333"] != 3000 {
		t.Fatal(minutes)
	}
	if _, err = listedRegularTicks([]map[string]any{row("13:34:00")}, "1519", "2026-07-31"); err == nil {
		t.Fatal("accepted a trade after the latest close")
	}
}

// The 2026 minute history goes from the newest month back (user, 2026-12-09):
// the stock page sees the corrected recent months first. Within a month the
// newest trading day comes first for every stock.
func TestMinuteHistoryRunsNewestMonthFirst(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s, Lane: "minute"}
	ids := map[string]int64{}
	for _, month := range [][2]string{{"2026-11-01", "2026-11-30"}, {"2026-12-01", "2026-12-08"}, {"2026-10-01", "2026-10-31"}} {
		id, e := s.Queue(ctx, "datasets", Params{Purpose: "minute-history", Start: month[0], End: month[1], Symbols: []string{"1303", "2330"}, Datasets: []string{"TaiwanStockKBar"}}, nil)
		if e != nil {
			t.Fatal(e)
		}
		ids[month[1]] = id
	}
	// The round-robin of long background work would otherwise pick the job
	// served longest ago.
	s.DB.Exec(ctx, `UPDATE jobs SET updated_at=now()-interval '1 hour' WHERE id=$1`, ids["2026-10-31"])
	for _, end := range []string{"2026-12-08", "2026-11-30", "2026-10-31"} {
		j, e := w.claim(ctx)
		if e != nil || j.ID != ids[end] {
			t.Fatal("claimed", j.ID, "for", end, e)
		}
		s.DB.Exec(ctx, `UPDATE jobs SET state='completed' WHERE id=$1`, j.ID)
	}
	p := Params{Purpose: "minute-history", Start: "2026-12-01", End: "2026-12-08", Symbols: []string{"1303", "2330"}, Datasets: []string{"TaiwanStockKBar"}}
	id := ids["2026-12-08"]
	s.DB.Exec(ctx, `UPDATE jobs SET state='running',checkpoint='{"prepared":true}' WHERE id=$1`, id)
	for _, symbol := range p.Symbols {
		for _, day := range []string{"2026-12-08", "2026-12-07", "2026-12-04"} {
			s.DB.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,$2,'TaiwanStockKBar',$3,$3)`, id, symbol, day)
		}
	}
	var order []string
	for range 4 {
		it, e := w.claimItem(ctx, job{ID: id, Kind: "datasets", Params: p})
		if e != nil {
			t.Fatal(e)
		}
		order = append(order, it.Start)
	}
	if order[0] != "2026-12-08" || order[1] != "2026-12-08" || order[2] != "2026-12-07" || order[3] != "2026-12-07" {
		t.Fatal("items not newest day first", order)
	}
}

// A stock that traded only odd lots has daily volume but no board-lot trade:
// its official minute file is empty, and a gap the snapshots left at the
// opening stays unknown unless the regular-session total, still zero after
// it, shows nothing traded (job 170037: 28 stocks on 2026-12-07).
func TestZeroCumulativeVolumeClosesAGap(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	_, e := s.DB.Exec(ctx, `CREATE TABLE zero_samples PARTITION OF sampled_minutes DEFAULT;
 INSERT INTO instruments(symbol,name,market,kind) VALUES('1264','odd lots only','tpex','stock'),('3064','board lots later','tpex','stock');
 INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES('1264','2026-12-07',1509,'tpex','official',1),('3064','2026-12-07',2001,'tpex','official',1);
 INSERT INTO sampled_minutes(date,symbol,minute,session,open,high,low,close,volume,last_total,first_at,last_at)
 SELECT '2026-12-07',s,t,'regular',20,20,20,20,CASE WHEN t='2026-12-07 09:00+08' THEN NULL ELSE 0 END,
 CASE WHEN s='3064' AND t>='2026-12-07 10:00+08' THEN 2000 ELSE 0 END,t,t
 FROM unnest(ARRAY['1264','3064']) s CROSS JOIN generate_series('2026-12-07 09:00+08'::timestamptz,'2026-12-07 13:24+08','1 minute') t;
 INSERT INTO intraday_recovery(kind,symbol,session,trading_date,query_date,dataset,gap_start,gap_end,due_at)
 SELECT 'stock',s,'regular','2026-12-07','2026-12-07','TaiwanStockKBar',g[1]::timestamptz,g[2]::timestamptz,'2026-12-07 16:00+08'
 FROM (VALUES ('1264',ARRAY['2026-12-07 09:00+08','2026-12-07 09:01+08']),('3064',ARRAY['2026-12-07 09:00+08','2026-12-07 09:01+08']),
  ('3064',ARRAY['2026-12-07 09:59+08','2026-12-07 10:30+08'])) v(s,g)`)
	if e != nil {
		t.Fatal(e)
	}
	now, _ := time.Parse(time.RFC3339, "2026-12-09T01:00:00+08:00")
	if e = s.RefreshRecoveries(ctx, now); e != nil {
		t.Fatal(e)
	}
	got, e := s.JSON(ctx, `SELECT jsonb_build_object('gap',symbol||' '||to_char(gap_start AT TIME ZONE 'Asia/Taipei','HH24:MI'),'state',state) FROM intraday_recovery ORDER BY symbol,gap_start`)
	if e != nil {
		t.Fatal(e)
	}
	// The board lots traded after 09:59 keep that gap open.
	closed := map[string]bool{"1264 09:00": true, "3064 09:00": true, "3064 09:59": false}
	if len(got) != len(closed) {
		t.Fatal(got)
	}
	for _, row := range got {
		if closed[row["gap"].(string)] != (row["state"] == "no_trades") {
			t.Fatal("gap states", got)
		}
	}
}

// A closed day has no minute bars and no tape: a history job creates no item
// for it, so it costs no request and no retry, and an item left from an
// older job ends without one. News keeps every calendar day.
func TestSessionDatasetsSkipClosedDays(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	vault, e := security.OpenVault(filepath.Join(t.TempDir(), "master.key"))
	if e != nil {
		t.Fatal(e)
	}
	encrypted, _ := vault.Encrypt("test-token")
	// Friday 12-04 and Monday 12-07 trade; 12-08 is a holiday on a weekday.
	if _, e = s.DB.Exec(ctx, `UPDATE providers SET encrypted_token=$1,enabled=true,sponsor_verified=true,paid_enabled=true,requests_per_hour=6000,official_limit=6000`, encrypted); e != nil {
		t.Fatal(e)
	}
	if _, e = s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('1303','test','twse','stock')`); e != nil {
		t.Fatal(e)
	}
	if _, e = s.DB.Exec(ctx, `INSERT INTO calendar(market,date,is_open,source) VALUES('all','2026-12-04',true,'test'),('all','2026-12-07',true,'test'),('all','2026-12-08',false,'test')`); e != nil {
		t.Fatal(e)
	}
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		hits++
		rw.Header().Set("Content-Type", "application/json")
		json.NewEncoder(rw).Encode(map[string]any{"status": 200, "msg": "success", "data": []map[string]any{}})
	}))
	defer srv.Close()
	t.Setenv("FINMIND_BASE_URL", srv.URL+"/api/v4/data")
	w := Worker{S: s, Vault: vault}
	p := Params{Purpose: "minute-history", Start: "2026-12-04", End: "2026-12-08", Symbols: []string{"1303"}, Datasets: []string{"TaiwanStockKBar", "TaiwanStockPriceTick", "TaiwanStockNews"}}
	id, e := QueueDatasets(ctx, s, p, nil)
	if e != nil {
		t.Fatal(e)
	}
	s.DB.Exec(ctx, `UPDATE jobs SET state='running' WHERE id=$1`, id)
	if e = w.prepareDatasets(ctx, job{ID: id, Kind: "datasets", Params: p}); e != nil {
		t.Fatal(e)
	}
	days := func(dataset string) string {
		var out string
		s.DB.QueryRow(ctx, `SELECT coalesce(string_agg(to_char(start_date,'MM-DD'),' ' ORDER BY start_date),'') FROM job_items WHERE job_id=$1 AND dataset=$2`, id, dataset).Scan(&out)
		return out
	}
	if days("TaiwanStockKBar") != "12-04 12-07" || days("TaiwanStockPriceTick") != "12-04 12-07" || days("TaiwanStockNews") != "12-04 12-05 12-06 12-07 12-08" {
		t.Fatal("items", days("TaiwanStockKBar"), "|", days("TaiwanStockPriceTick"), "|", days("TaiwanStockNews"))
	}
	// An item an older job made for the holiday ends without a request.
	s.DB.Exec(ctx, `DELETE FROM job_items WHERE job_id=$1`, id)
	s.DB.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,'1303','TaiwanStockPriceTick','2026-12-08','2026-12-08'),($1,'1303','TaiwanStockKBar','2026-12-06','2026-12-06')`, id)
	s.DB.Exec(ctx, `UPDATE jobs SET state='running' WHERE id=$1`, id)
	j := job{ID: id, Kind: "datasets", Params: p}
	for range 2 {
		it, e := w.claimItem(ctx, j)
		if e != nil {
			t.Fatal(e)
		}
		if e = w.downloadItem(ctx, j, it); e != nil {
			t.Fatal(it.Dataset, e)
		}
	}
	var closed int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items WHERE job_id=$1 AND state='no_data' AND message LIKE '休市日%'`, id).Scan(&closed)
	if closed != 2 || hits != 0 {
		t.Fatal("closed days asked the source", closed, hits)
	}
	// A trading day on which the exchange reports no volume has no bars either;
	// a day with volume is asked.
	s.DB.Exec(ctx, `INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES('1303','2026-12-04',0,'twse','official',1),('1303','2026-12-07',5000,'twse','official',1)`)
	s.DB.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,'1303','TaiwanStockKBar','2026-12-04','2026-12-04')`, id)
	s.DB.Exec(ctx, `UPDATE jobs SET state='running' WHERE id=$1`, id)
	it, e := w.claimItem(ctx, j)
	if e != nil {
		t.Fatal(e)
	}
	if e = w.downloadItem(ctx, j, it); e != nil {
		t.Fatal(e)
	}
	var message string
	s.DB.QueryRow(ctx, `SELECT message FROM job_items WHERE id=$1`, it.ID).Scan(&message)
	if message != idleSessionMessage || hits != 0 {
		t.Fatal("zero-volume day asked the source", message, hits)
	}
	// Nor does a day whose prices are 0 while only odd lots traded: the source
	// never has a bar for it, and asking spent three attempts (2026-12-18).
	if _, e = s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('1304','odd lots','twse','stock');
 INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision) VALUES('1304','2026-12-07',0,0,0,0,612,9000,'twse','official',1)`); e != nil {
		t.Fatal(e)
	}
	s.DB.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,'1304','TaiwanStockKBar','2026-12-07','2026-12-07')`, id)
	s.DB.Exec(ctx, `UPDATE jobs SET state='running' WHERE id=$1`, id)
	if it, e = w.claimItem(ctx, j); e != nil {
		t.Fatal(e)
	}
	if e = w.downloadItem(ctx, j, it); e != nil {
		t.Fatal(e)
	}
	var state string
	s.DB.QueryRow(ctx, `SELECT state,message FROM job_items WHERE id=$1`, it.ID).Scan(&state, &message)
	if state != "no_data" || message != oddLotSessionMessage || hits != 0 {
		t.Fatal("odd-lot-only day asked the source", state, message, hits)
	}
	s.DB.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,'1303','TaiwanStockKBar','2026-12-07','2026-12-07')`, id)
	s.DB.Exec(ctx, `UPDATE jobs SET state='running' WHERE id=$1`, id)
	if it, e = w.claimItem(ctx, j); e != nil {
		t.Fatal(e)
	}
	w.downloadItem(ctx, j, it)
	if hits != 1 {
		t.Fatal("a traded day was not asked", hits)
	}
}
