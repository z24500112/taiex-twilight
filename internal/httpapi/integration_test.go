package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"twstock/internal/security"
	"twstock/internal/store"
)

func TestPostgresAuthAndWorkflow(t *testing.T) {
	database := os.Getenv("TEST_DATABASE_URL")
	if database == "" {
		t.Skip("set TEST_DATABASE_URL for isolated PostgreSQL integration test")
	}
	ctx := context.Background()
	admin, e := pgxpool.New(ctx, database)
	if e != nil {
		t.Fatal(e)
	}
	defer admin.Close()
	schema := fmt.Sprintf("twstock_test_%d", time.Now().UnixNano())
	quoted := pgx.Identifier{schema}.Sanitize()
	if _, e = admin.Exec(ctx, "CREATE SCHEMA "+quoted); e != nil {
		t.Fatal(e)
	}
	defer admin.Exec(ctx, "DROP SCHEMA "+quoted+" CASCADE")
	u, e := url.Parse(database)
	if e != nil {
		t.Fatal(e)
	}
	q := u.Query()
	q.Set("search_path", schema)
	u.RawQuery = q.Encode()
	s, e := store.Open(ctx, u.String())
	if e != nil {
		t.Fatal(e)
	}
	defer s.DB.Close()
	vault, e := security.OpenVault(filepath.Join(t.TempDir(), "master.key"))
	if e != nil {
		t.Fatal(e)
	}
	app := &Server{S: s, Vault: vault, WebDir: t.TempDir()}
	server := httptest.NewServer(app.Handler())
	defer server.Close()
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}
	csrf := ""
	request := func(method, path string, body any, withCSRF bool, origin string) (int, map[string]any) {
		t.Helper()
		var data []byte
		if body != nil {
			data, _ = json.Marshal(body)
		}
		req, _ := http.NewRequest(method, server.URL+"/api/v1"+path, bytes.NewReader(data))
		req.Header.Set("Content-Type", "application/json")
		if withCSRF {
			req.Header.Set("X-CSRF-Token", csrf)
		}
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		resp, e := client.Do(req)
		if e != nil {
			t.Fatal(e)
		}
		defer resp.Body.Close()
		var out map[string]any
		if e = json.NewDecoder(resp.Body).Decode(&out); e != nil {
			t.Fatal(e)
		}
		return resp.StatusCode, out
	}
	code, _ := request("GET", "/overview", nil, false, "")
	if code != 401 {
		t.Fatal("unauthenticated", code)
	}
	code, out := request("POST", "/auth/setup", map[string]any{"username": "tester", "password": "a-long-test-password"}, false, "")
	if code != 202 {
		t.Fatal("setup must require OTP", code)
	}
	if unauth, _ := request("GET", "/overview", nil, false, ""); unauth != 401 {
		t.Fatal("password-only access")
	}
	code, out = completeTestOTP(t, app, client, server.URL, out)
	if code != 200 {
		t.Fatal("OTP enrollment failed", code)
	}
	csrf = out["csrf"].(string)
	code, _ = request("POST", "/auth/setup", map[string]any{"username": "other", "password": "a-long-test-password"}, false, "")
	if code != 409 {
		t.Fatal("setup allowed twice", code)
	}
	code, _ = request("POST", "/jobs", map[string]any{"kind": "recalculate", "params": map[string]any{}}, false, "")
	if code != 403 {
		t.Fatal("missing csrf", code)
	}
	code, _ = request("POST", "/jobs", map[string]any{"kind": "recalculate", "params": map[string]any{}}, true, "https://evil.example")
	if code != 403 {
		t.Fatal("cross origin", code)
	}
	code, out = request("POST", "/jobs", map[string]any{"kind": "recalculate", "params": map[string]any{}}, true, "")
	if code != 202 {
		t.Fatal(code, out)
	}
	code, out = request("GET", "/overview", nil, false, "")
	if code != 200 {
		t.Fatal(code, out)
	}
	_, e = s.DB.Exec(ctx, "INSERT INTO instruments(symbol,name,market) VALUES('2330','台積電','twse')")
	if e != nil {
		t.Fatal(e)
	}
	code, out = request("PUT", "/watchlists/2330", nil, true, "")
	if code != 200 {
		t.Fatal(code, out)
	}
	code, out = request("GET", "/instruments?watch=true", nil, false, "")
	if code != 200 || len(out["items"].([]any)) != 1 {
		t.Fatal(code, out)
	}
	code, out = request("PUT", "/providers/finmind", map[string]any{"token": "secret-never-return", "enabled": true, "paid_enabled": true, "requests_per_hour": 250}, true, "")
	if code != 200 {
		t.Fatal(code, out)
	}
	code, out = request("GET", "/providers", nil, false, "")
	b, _ := json.Marshal(out)
	if code != 200 || strings.Contains(string(b), "secret-never-return") {
		t.Fatal("secret leaked", code)
	}
	code, out = request("POST", "/rules", map[string]any{"name": "v2", "params": map[string]float64{"hold_volume_min": .05, "launch_volume_min": .1, "launch_trust_min": .01, "launch_broker_min": .01, "improve_broker_min": .01, "direction_trust_min": .02}}, true, "")
	if code != 202 || out["job_id"] == nil {
		t.Fatal(code, out)
	}

	// Upload and commit routes are retired; stored Excel metrics remain readable.
	code, _ = request("POST", "/imports/preview", map[string]any{}, true, "")
	if code != 404 {
		t.Fatal("retired import route", code)
	}
	code, _ = request("POST", "/imports/1/commit", map[string]any{}, true, "")
	if code != 404 {
		t.Fatal("retired commit route", code)
	}
	code, out = request("GET", "/jobs", nil, false, "")
	if code != 200 {
		t.Fatal(code, out)
	}
	firstJob := int64(out["items"].([]any)[0].(map[string]any)["id"].(float64))
	code, out = request("POST", fmt.Sprintf("/jobs/%d/control", firstJob), map[string]any{"action": "pause"}, true, "")
	if code != 200 {
		t.Fatal(code, out)
	}
	var jobState string
	s.DB.QueryRow(ctx, "SELECT state FROM jobs WHERE id=$1", firstJob).Scan(&jobState)
	if jobState != "paused" {
		t.Fatal(jobState)
	}
	code, out = request("POST", fmt.Sprintf("/jobs/%d/control", firstJob), map[string]any{"action": "resume"}, true, "")
	if code != 200 {
		t.Fatal(code, out)
	}
	s.DB.QueryRow(ctx, "SELECT state FROM jobs WHERE id=$1", firstJob).Scan(&jobState)
	if jobState != "queued" {
		t.Fatal(jobState)
	}

	t.Run("background job pagination", func(t *testing.T) {
		// All fixture writes stay in this test's isolated schema.
		if _, err := s.DB.Exec(ctx, "UPDATE jobs SET state='completed'; INSERT INTO jobs(kind,state) SELECT 'sync','completed' FROM generate_series(1,23)"); err != nil {
			t.Fatal(err)
		}
		var count, oldest int
		if err := s.DB.QueryRow(ctx, "SELECT count(*)::int,min(id)::int FROM jobs").Scan(&count, &oldest); err != nil {
			t.Fatal(err)
		}
		if _, err := s.DB.Exec(ctx, "UPDATE jobs SET state='running' WHERE id=$1", oldest); err != nil {
			t.Fatal(err)
		}
		if _, err := s.DB.Exec(ctx, "UPDATE jobs SET state='queued' WHERE id=$1", oldest+1); err != nil {
			t.Fatal(err)
		}
		status, first := request("GET", "/jobs", nil, false, "")
		if status != 200 {
			t.Fatal(status, first)
		}
		if first["page"] != float64(1) || first["page_size"] != float64(10) || first["total"] != float64(count) || len(first["items"].([]any)) != 10 {
			t.Fatal(first)
		}
		if _, err := time.Parse(time.RFC3339Nano, first["server_time"].(string)); err != nil {
			t.Fatal("missing server clock for countdown", err)
		}
		active := first["active_job"].(map[string]any)
		if active["id"] != float64(oldest) || active["state"] != "running" {
			t.Fatal("active job was limited to visible page", active)
		}
		previous := float64(count + 1)
		previousState := ""
		seen := map[float64]bool{}
		for index, value := range first["items"].([]any) {
			row := value.(map[string]any)
			id := row["id"].(float64)
			state := row["state"].(string)
			if index == 0 && (id != float64(oldest) || state != "running") {
				t.Fatal("running must lead across all pages", row)
			}
			if index == 1 && (id != float64(oldest+1) || state != "queued") {
				t.Fatal("queued must follow running", row)
			}
			if index >= 2 && state != "completed" {
				t.Fatal("completed must follow queued", row)
			}
			if state == previousState && id >= previous {
				t.Fatal("same status is not newest first")
			}
			previousState = state
			previous = id
			seen[id] = true
		}
		if !seen[float64(oldest)] {
			t.Fatal("active job should be promoted to the first page")
		}
		status, second := request("GET", "/jobs?page=2&page_size=10", nil, false, "")
		if status != 200 || second["page"] != float64(2) || len(second["items"].([]any)) != 10 {
			t.Fatal(status, second)
		}
		for _, value := range second["items"].([]any) {
			if seen[value.(map[string]any)["id"].(float64)] {
				t.Fatal("duplicate item across pages")
			}
		}
		// Progress polling stays on the requested page.
		if _, err := s.DB.Exec(ctx, "UPDATE jobs SET done=done+1 WHERE id=$1", oldest); err != nil {
			t.Fatal(err)
		}
		status, second = request("GET", "/jobs?page=2&page_size=10", nil, false, "")
		if status != 200 || second["page"] != float64(2) || second["active_job"].(map[string]any)["done"] != float64(1) {
			t.Fatal(status, second)
		}
		status, last := request("GET", "/jobs?page=999&page_size=10", nil, false, "")
		pages := (count + 9) / 10
		if status != 200 || last["page"] != float64(pages) || last["total_pages"] != float64(pages) || len(last["items"].([]any)) != count-(pages-1)*10 {
			t.Fatal(status, last)
		}
		for _, size := range []int{20, 50} {
			status, result := request("GET", fmt.Sprintf("/jobs?page=1&page_size=%d", size), nil, false, "")
			expected := size
			if count < expected {
				expected = count
			}
			if status != 200 || result["page_size"] != float64(size) || len(result["items"].([]any)) != expected {
				t.Fatal(status, result)
			}
		}
		status, clamped := request("GET", "/jobs?page=-10&page_size=5000", nil, false, "")
		if status != 200 || clamped["page"] != float64(1) || clamped["page_size"] != float64(100) {
			t.Fatal(status, clamped)
		}
		status, defaults := request("GET", "/jobs?page=invalid&page_size=invalid", nil, false, "")
		if status != 200 || defaults["page"] != float64(1) || defaults["page_size"] != float64(10) {
			t.Fatal(status, defaults)
		}
		// State changes are sorted globally before slicing the page, not just within a page.
		if _, err := s.DB.Exec(ctx, "UPDATE jobs SET state='completed' WHERE id=$1;", oldest); err != nil {
			t.Fatal(err)
		}
		if _, err := s.DB.Exec(ctx, "UPDATE jobs SET state='running' WHERE id=$1", oldest+1); err != nil {
			t.Fatal(err)
		}
		if _, err := s.DB.Exec(ctx, "UPDATE jobs SET state='queued' WHERE id=$1", oldest+2); err != nil {
			t.Fatal(err)
		}
		status, reordered := request("GET", "/jobs?page=1&page_size=2", nil, false, "")
		if status != 200 {
			t.Fatal(status, reordered)
		}
		items := reordered["items"].([]any)
		if items[0].(map[string]any)["id"] != float64(oldest+1) || items[1].(map[string]any)["id"] != float64(oldest+2) {
			t.Fatal("state transition did not reorder", items)
		}
		if _, err := s.DB.Exec(ctx, "INSERT INTO jobs(kind,state) VALUES('sync','waiting'),('sync','paused'),('sync','needs_input'),('sync','completed_with_errors'),('sync','waiting')"); err != nil {
			t.Fatal(err)
		}
		status, all := request("GET", "/jobs?page_size=100", nil, false, "")
		if status != 200 {
			t.Fatal(status, all)
		}
		items = all["items"].([]any)
		for i, state := range []string{"running", "waiting", "waiting", "paused", "queued", "completed_with_errors"} {
			if items[i].(map[string]any)["state"] != state {
				t.Fatal("waiting and paused must precede queued and completed", items)
			}
		}
		if items[1].(map[string]any)["id"].(float64) <= items[2].(map[string]any)["id"].(float64) {
			t.Fatal("waiting jobs must be newest first")
		}
		if items[5].(map[string]any)["state"] != "completed_with_errors" {
			t.Fatal("completed with errors belongs to completed group")
		}
		if items[len(items)-1].(map[string]any)["state"] != "needs_input" {
			t.Fatal("unexpected order for other statuses", items)
		}
		for _, item := range items {
			if _, ok := item.(map[string]any)["status_order"]; ok {
				t.Fatal("internal sort key leaked into API")
			}
		}

		// Filter the full set before pagination, while keeping the global activity indicator.
		for _, filter := range []struct {
			state string
			count int
		}{
			{"running", 1}, {"waiting", 2}, {"paused", 1}, {"queued", 1}, {"completed", count - 1},
		} {
			status, filtered := request("GET", "/jobs?state="+filter.state+"&page_size=100", nil, false, "")
			if status != 200 || filtered["state"] != filter.state || filtered["total"] != float64(filter.count) || len(filtered["items"].([]any)) != filter.count {
				t.Fatal("incorrect filtered total", filter.state, status, filtered)
			}
			if filtered["active_job"].(map[string]any)["state"] != "running" {
				t.Fatal("filter hid global active job", filter.state, filtered)
			}
			previous := float64(1 << 53)
			for _, entry := range filtered["items"].([]any) {
				row := entry.(map[string]any)
				if row["state"] != filter.state && !(filter.state == "completed" && row["state"] == "completed_with_errors") {
					t.Fatal("row does not match filter", filter.state, row)
				}
				id := row["id"].(float64)
				if id >= previous {
					t.Fatal("filtered items are not newest first")
				}
				previous = id
			}
			if filter.state == "completed" && filtered["items"].([]any)[0].(map[string]any)["state"] != "completed_with_errors" {
				t.Fatal("completed filter excluded completed-with-errors")
			}
		}
		status, completedFirst := request("GET", "/jobs?state=completed&page_size=10", nil, false, "")
		if status != 200 {
			t.Fatal(status, completedFirst)
		}
		status, completedSecond := request("GET", "/jobs?state=completed&page=2&page_size=10", nil, false, "")
		if status != 200 || completedSecond["page"] != float64(2) || completedSecond["total_pages"] != float64((count-1+9)/10) || len(completedSecond["items"].([]any)) != 10 {
			t.Fatal("filtered pagination is incorrect", status, completedSecond)
		}
		filteredSeen := map[float64]bool{}
		for _, entry := range completedFirst["items"].([]any) {
			filteredSeen[entry.(map[string]any)["id"].(float64)] = true
		}
		for _, entry := range completedSecond["items"].([]any) {
			if filteredSeen[entry.(map[string]any)["id"].(float64)] {
				t.Fatal("duplicate across filtered pages")
			}
		}
		status, filteredLast := request("GET", "/jobs?state=paused&page=999&page_size=10", nil, false, "")
		if status != 200 || filteredLast["page"] != float64(1) || filteredLast["total_pages"] != float64(1) || filteredLast["total"] != float64(1) {
			t.Fatal("page clamp used unfiltered count", status, filteredLast)
		}
		status, invalidFilter := request("GET", "/jobs?state=bogus", nil, false, "")
		if status != 400 {
			t.Fatal("invalid state must not silently return all jobs", status, invalidFilter)
		}

		nextRetry := time.Now().UTC().Add(5 * time.Minute).Truncate(time.Second)
		if _, err := s.DB.Exec(ctx, "UPDATE jobs SET next_run=$1 WHERE state='waiting'", nextRetry); err != nil {
			t.Fatal(err)
		}
		status, waitingPage := request("GET", "/jobs?page=1&page_size=2", nil, false, "")
		if status != 200 || waitingPage["items"].([]any)[1].(map[string]any)["state"] != "waiting" {
			t.Fatal("waiting priority must apply before pagination", status, waitingPage)
		}
		waitingJob := waitingPage["items"].([]any)[1].(map[string]any)
		parsedRetry, err := time.Parse(time.RFC3339Nano, waitingJob["next_run"].(string))
		if err != nil || !parsedRetry.Equal(nextRetry) {
			t.Fatal("list must expose the persisted retry schedule", parsedRetry, err)
		}
		waitingID := int64(waitingJob["id"].(float64))
		status, retryDetail := request("GET", fmt.Sprintf("/jobs/%d", waitingID), nil, false, "")
		if status != 200 || retryDetail["next_run"] != waitingJob["next_run"] {
			t.Fatal("detail retry time differs from list", status, retryDetail)
		}
		if _, err := time.Parse(time.RFC3339Nano, retryDetail["server_time"].(string)); err != nil {
			t.Fatal("detail missing server clock", err)
		}
		status, pausedPage := request("GET", "/jobs?page=2&page_size=2", nil, false, "")
		if status != 200 || pausedPage["items"].([]any)[1].(map[string]any)["state"] != "paused" {
			t.Fatal("paused priority must apply before pagination", status, pausedPage)
		}
		if _, err := s.DB.Exec(ctx, "UPDATE jobs SET state='completed' WHERE state='running'"); err != nil {
			t.Fatal(err)
		}
		status, waitingSummary := request("GET", "/jobs?page=2&page_size=2", nil, false, "")
		if status != 200 || waitingSummary["active_job"].(map[string]any)["state"] != "waiting" || waitingSummary["active_job"].(map[string]any)["id"] != items[1].(map[string]any)["id"] {
			t.Fatal("summary must prioritize waiting when no job is running", status, waitingSummary)
		}
		status, emptyFilter := request("GET", "/jobs?state=running&page=99", nil, false, "")
		if status != 200 || emptyFilter["total"] != float64(0) || emptyFilter["page"] != float64(1) || len(emptyFilter["items"].([]any)) != 0 || emptyFilter["active_job"].(map[string]any)["state"] != "waiting" {
			t.Fatal("empty filter lost paging or global activity", status, emptyFilter)
		}
		status, pausedRetry := request("POST", fmt.Sprintf("/jobs/%d/control", waitingID), map[string]any{"action": "pause"}, true, "")
		if status != 200 {
			t.Fatal(status, pausedRetry)
		}
		status, pausedRetry = request("GET", fmt.Sprintf("/jobs/%d", waitingID), nil, false, "")
		if status != 200 || pausedRetry["state"] != "paused" || pausedRetry["next_run"] != waitingJob["next_run"] {
			t.Fatal("pause must retain the timestamp without scheduling the job", status, pausedRetry)
		}
		status, remainingWaiting := request("GET", "/jobs?state=waiting", nil, false, "")
		if status != 200 || remainingWaiting["total"] != float64(1) || remainingWaiting["items"].([]any)[0].(map[string]any)["id"] == float64(waitingID) {
			t.Fatal("paused job remained in waiting filter", status, remainingWaiting)
		}
		status, nowPaused := request("GET", "/jobs?state=paused", nil, false, "")
		if status != 200 || nowPaused["total"] != float64(2) || nowPaused["items"].([]any)[0].(map[string]any)["id"] != float64(waitingID) {
			t.Fatal("paused filter did not update", status, nowPaused)
		}
		if _, err := s.DB.Exec(ctx, "UPDATE jobs SET state='completed' WHERE state='waiting'"); err != nil {
			t.Fatal(err)
		}
		status, pausedSummary := request("GET", "/jobs?page_size=2", nil, false, "")
		if status != 200 || pausedSummary["items"].([]any)[0].(map[string]any)["state"] != "paused" || pausedSummary["active_job"].(map[string]any)["state"] != "queued" {
			t.Fatal("paused jobs must be visible but not shown as automatically executable", status, pausedSummary)
		}
		if _, err := s.DB.Exec(ctx, "DELETE FROM jobs"); err != nil {
			t.Fatal(err)
		}
		status, empty := request("GET", "/jobs?page=99", nil, false, "")
		if status != 200 || empty["total"] != float64(0) || empty["page"] != float64(1) || empty["total_pages"] != float64(1) || len(empty["items"].([]any)) != 0 || empty["active_job"] != nil {
			t.Fatal(status, empty)
		}
	})

	t.Run("full price history and analysis date cutoff", func(t *testing.T) {
		_, err := s.DB.Exec(ctx, `INSERT INTO prices(symbol,date,open,high,low,close,volume,market,source,revision)
  SELECT '2330',DATE '2000-01-01'+n,100,110,90,105,1000,'twse','test',1 FROM generate_series(0,6004) AS s(n);
  INSERT INTO prices(symbol,date,open,high,low,close,volume,market,source,revision)
  VALUES('2330','2050-01-01',100,110,90,105,1000,'twse','test',1)`)
		if err != nil {
			t.Fatal(err)
		}
		status, small := request("GET", "/prices/2330?start=2000-01-01&end=2000-01-03", nil, false, "")
		if status != 200 || small["history"] != "range" || len(small["items"].([]any)) != 3 {
			t.Fatal(status, small)
		}
		status, history := request("GET", "/prices/2330?history=all&end=2026-10-29", nil, false, "")
		if status != 200 {
			t.Fatal(status, history)
		}
		entries := history["items"].([]any)
		lastDate := time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC).AddDate(0, 0, 6004).Format("2006-01-02")
		if len(entries) != 6005 || history["total"] != float64(6005) || history["history"] != "all" || history["available_from"] != "2000-01-01" || history["available_to"] != lastDate {
			t.Fatalf("history truncated or metadata incorrect: count=%d total=%v from=%v to=%v", len(entries), history["total"], history["available_from"], history["available_to"])
		}
		if entries[0].(map[string]any)["date"] != "2000-01-01" || entries[len(entries)-1].(map[string]any)["date"] != lastDate {
			t.Fatal("history not chronological or leaked future data")
		}
		status, cutoff := request("GET", "/prices/2330?history=all&end=2000-01-03", nil, false, "")
		if status != 200 || cutoff["total"] != float64(3) || cutoff["available_to"] != "2000-01-03" {
			t.Fatal("cutoff ignored", status, cutoff)
		}
		status, legacy := request("GET", "/prices/2330?start=2000-01-01&end=2026-10-29", nil, false, "")
		if status != 200 || len(legacy["items"].([]any)) != 6000 || legacy["history"] != "range" {
			t.Fatal("legacy interval mode changed", status)
		}
		for _, path := range []string{"/prices/2330?history=all&end=1999-12-31", "/prices/9999?history=all&end=2026-10-29"} {
			status, empty := request("GET", path, nil, false, "")
			if status != 200 || len(empty["items"].([]any)) != 0 || empty["total"] != float64(0) || empty["available_from"] != nil || empty["available_to"] != nil {
				t.Fatal("empty metadata invalid", status, empty)
			}
		}
		status, _ = request("GET", "/prices/2330?history=all&start=2000-01-01&end=2026-10-29", nil, false, "")
		if status != 400 {
			t.Fatal("ambiguous range accepted")
		}
		status, _ = request("GET", "/prices/2330?history=invalid&end=2026-10-29", nil, false, "")
		if status != 400 {
			t.Fatal("invalid history mode accepted")
		}
	})

	t.Run("coverage distinguishes confirmed no trades from missing", func(t *testing.T) {
		if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market) VALUES('1293','coverage fixture','emerging');
 INSERT INTO prices(symbol,date,volume,amount,source,market,revision) VALUES('1293','2026-11-04',0,0,'finmind','emerging',1);
 INSERT INTO raw_data(source,dataset,symbol,date,payload,revision) VALUES('finmind','prices','1293','2026-11-04',
 '[{"stock_id":"1293","date":"2026-11-04","Trading_Volume":0,"Trading_money":0,"Trading_turnover":0}]',1);`); err != nil {
			t.Fatal(err)
		}
		check := func(confirmed bool) {
			t.Helper()
			code, out := request("GET", "/coverage/1293", nil, false, "")
			if code != 200 || len(out["items"].([]any)) != 1 {
				t.Fatal(code, out)
			}
			row := out["items"].([]any)[0].(map[string]any)
			missing, _ := json.Marshal(row["missing"])
			if row["confirmed_no_trades"] != confirmed || strings.Contains(string(missing), "broker") == confirmed || !strings.Contains(string(missing), "institutions") {
				t.Fatal("source evidence and analysis coverage disagree", row)
			}
		}
		check(true)
		if _, err := s.DB.Exec(ctx, `UPDATE raw_data SET payload=payload #- '{0,Trading_turnover}' WHERE symbol='1293'`); err != nil {
			t.Fatal(err)
		}
		check(false)
	})
	t.Run("the coverage list counts every match and pages through it once", func(t *testing.T) {
		if _, err := s.DB.Exec(ctx, `INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows,message,checked_at)
 SELECT '1293','fixture',day::date,day::date,'finmind',CASE WHEN n%3=0 THEN 'unavailable' ELSE 'fetched' END,n,'',now()+n*interval '1 second'
 FROM generate_series(1,120) n, LATERAL (SELECT '2026-01-01'::date+n AS day) d`); err != nil {
			t.Fatal(err)
		}
		list := func(query string) []map[string]any {
			t.Helper()
			code, out := request("GET", "/coverage?symbol=1293"+query, nil, false, "")
			if code != 200 || len(out["summary"].([]any)) == 0 {
				t.Fatal(code, out)
			}
			rows := []map[string]any{}
			for _, x := range out["items"].([]any) {
				rows = append(rows, x.(map[string]any))
			}
			return rows
		}
		seen, last := map[float64]bool{}, 121.0
		for page, want := range []int{50, 50, 20, 0} {
			rows := list(fmt.Sprintf("&page=%d", page+1))
			if len(rows) != want {
				t.Fatal("page", page+1, len(rows))
			}
			for _, row := range rows {
				n := row["rows"].(float64)
				if seen[n] || n >= last || row["total_count"] != 120.0 || row["name"] != "coverage fixture" || row["market"] != "emerging" {
					t.Fatal("page", page+1, row)
				}
				seen[n], last = true, n
			}
		}
		if rows := list("&status=unavailable"); len(rows) != 40 || rows[0]["total_count"] != 40.0 || rows[0]["rows"] != 120.0 {
			t.Fatal("one status", len(rows), rows[0])
		}
	})
	// Exercise the real screening/backtest workers and live quote routes during an
	// active post-close gate. No background download is necessary for these users.
	if _, err := s.DB.Exec(ctx, `INSERT INTO postclose_days(day,starts_at) VALUES(current_date,now()-interval '1 hour');
 INSERT INTO postclose_releases(day,source,dataset,name,due_at) VALUES(current_date,'stock','pending-test','等待晚間發布',now()+interval '1 hour')`); err != nil {
		t.Fatal(err)
	}
	t.Run("Screening and isolation", func(t *testing.T) { testScreeningAPI(t, s, request) })
	t.Run("Research strategies and isolation", func(t *testing.T) { testResearchAPI(t, s, request) })
	t.Run("Quality tracking and indicators", func(t *testing.T) { testQualityAPI(t, s, request) })
	t.Run("Sponsor API and minute aggregation", func(t *testing.T) { testSponsorAPI(t, s, request) })
	code, out = request("POST", "/auth/password", map[string]any{"current_password": "a-long-test-password", "new_password": "another-long-password"}, true, "")
	if code != 200 {
		t.Fatal(code, out)
	}
	code, _ = request("GET", "/auth/me", nil, false, "")
	if code != 401 {
		t.Fatal("password did not revoke sessions")
	}
}
