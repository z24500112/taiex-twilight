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
	"sync"
	"testing"
	"time"
	"twstock/internal/security"
	"twstock/internal/store"
)

func TestMembershipApprovalIsolationAndReset(t *testing.T) {
	database := os.Getenv("TEST_DATABASE_URL")
	if database == "" {
		t.Skip("PostgreSQL integration required")
	}
	ctx := context.Background()
	pool, e := pgxpool.New(ctx, database)
	if e != nil {
		t.Fatal(e)
	}
	defer pool.Close()
	schema := fmt.Sprintf("members_test_%d", time.Now().UnixNano())
	quoted := pgx.Identifier{schema}.Sanitize()
	if _, e = pool.Exec(ctx, "CREATE SCHEMA "+quoted); e != nil {
		t.Fatal(e)
	}
	defer pool.Exec(ctx, "DROP SCHEMA "+quoted+" CASCADE")
	u, _ := url.Parse(database)
	q := u.Query()
	q.Set("search_path", schema)
	u.RawQuery = q.Encode()
	st, e := store.Open(ctx, u.String())
	if e != nil {
		t.Fatal(e)
	}
	defer st.DB.Close()
	vault, e := security.OpenVault(filepath.Join(t.TempDir(), "key"))
	if e != nil {
		t.Fatal(e)
	}
	app := &Server{S: st, Vault: vault}
	srv := httptest.NewServer(app.Handler())
	defer srv.Close()
	type session struct {
		client *http.Client
		csrf   string
		uid    int64
	}
	makeSession := func() *session { jar, _ := cookiejar.New(nil); return &session{client: &http.Client{Jar: jar}} }
	admin, member, anon := makeSession(), makeSession(), makeSession()
	request := func(c *session, method, path string, body any, want int) map[string]any {
		t.Helper()
		b, _ := json.Marshal(body)
		req, _ := http.NewRequest(method, srv.URL+"/api/v1"+path, bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-CSRF-Token", c.csrf)
		resp, err := c.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out map[string]any
		json.NewDecoder(resp.Body).Decode(&out)
		status := resp.StatusCode
		if status == 202 && want == 200 && (path == "/auth/setup" || path == "/auth/login") {
			status, out = completeTestOTP(t, app, c.client, srv.URL, out)
		}
		if status != want {
			t.Fatalf("%s %s = %d, want %d: %v", method, path, status, want, out["error"])
		}
		if token, ok := out["csrf"].(string); ok {
			c.csrf = token
			if u, ok := out["user"].(map[string]any); ok {
				c.uid = int64(u["id"].(float64))
			}
		}
		return out
	}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := st.DB.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	credentials := map[string]any{"username": "Administrator", "password": "long-test-password-123"}
	request(admin, "POST", "/auth/setup", credentials, 200)
	aPath := fmt.Sprintf("/admin/users/%d", admin.uid)
	request(admin, "PUT", aPath, map[string]any{"role": "member", "status": "active", "reason": "last admin check"}, 409)
	registration := map[string]any{"username": "Researcher", "display_name": "研究會員", "email": " Researcher+notes@EXAMPLE.COM ", "password": "long-member-password-123", "confirm_password": "long-member-password-123"}
	request(anon, "POST", "/auth/register", registration, 201)
	// Email lifecycle is covered separately; this fixture starts after verification.
	if _, err := st.DB.Exec(ctx, `UPDATE users SET email_verified_at=now() WHERE username=$1`, "Researcher"); err != nil {
		t.Fatal(err)
	}
	registration["username"] = "RESEARCHER"
	request(anon, "POST", "/auth/register", registration, 409)
	login := map[string]any{"username": "researcher", "password": "long-member-password-123"}
	request(member, "POST", "/auth/login", login, 403)
	request(member, "GET", "/overview", nil, 401)
	listing := request(admin, "GET", "/admin/users?status=pending&q=研究", nil, 200)
	pending := listing["items"].([]any)[0].(map[string]any)
	if pending["email"] != "Researcher+notes@example.com" {
		t.Fatal("contact email not normalized or listed")
	}
	byEmail := request(admin, "GET", "/admin/users?q=researcher%2Bnotes%40example.com", nil, 200)
	if byEmail["total"].(float64) != 1 {
		t.Fatal("email search did not match")
	}
	uid := int64(pending["id"].(float64))
	path := fmt.Sprintf("/admin/users/%d", uid)
	request(admin, "PUT", path, map[string]any{"role": "member", "status": "active", "reason": "核准研究使用"}, 200)
	out := request(member, "POST", "/auth/login", login, 200)
	if out["user"].(map[string]any)["email"] != "Researcher+notes@example.com" {
		t.Fatal("OTP response contact email missing")
	}
	me := request(member, "GET", "/auth/me", nil, 200)
	if me["user"].(map[string]any)["email"] != "Researcher+notes@example.com" {
		t.Fatal("own email missing")
	}
	request(anon, "GET", "/admin/users?q=example.com", nil, 401)
	if out["user"].(map[string]any)["role"] != "member" {
		t.Fatal(out)
	}
	for _, route := range []struct{ method, path string }{{"GET", "/admin/users"}, {"GET", "/providers"}, {"PUT", "/providers/finmind"}, {"POST", "/providers/finmind/test"}, {"POST", "/rules"}, {"POST", "/jobs"}, {"POST", "/realtime/interest/2330"}, {"POST", aPath + "/reset-link"}, {"PUT", aPath}} {
		request(member, route.method, route.path, map[string]any{}, 403)
	}
	request(member, "POST", "/backtests", map[string]any{"version_id": 1, "start": "2026-01-01", "end": "2026-02-01", "fill_missing": true}, 403)
	request(member, "POST", "/backtests/preflight", map[string]any{"version_id": 1, "fill_missing": true}, 403)
	var otherUID int64
	if e = st.DB.QueryRow(ctx, `INSERT INTO users(username,password_hash,display_name,role,status) SELECT 'OtherResearcher',password_hash,'另一會員','member','active' FROM users WHERE id=$1 RETURNING id`, uid).Scan(&otherUID); e != nil {
		t.Fatal(e)
	}
	exec(`INSERT INTO jobs(kind,created_by,state,message) VALUES
 ('datasets',$1,'running','global'),('datasets',$2,'running','global member owner'),
 ('screening',$1,'queued','admin research'),('backtest',$1,'paused','admin backtest'),
 ('screening',$3,'running','other research'),('backtest',$3,'waiting','other backtest'),
 ('screening',$2,'waiting','member research'),('backtest',$2,'queued','member backtest')`, admin.uid, uid, otherUID)
	jobID := func(message string) int64 {
		t.Helper()
		var jid int64
		if err := st.DB.QueryRow(ctx, `SELECT id FROM jobs WHERE message=$1`, message).Scan(&jid); err != nil {
			t.Fatal(err)
		}
		return jid
	}
	screeningID, backtestID := jobID("member research"), jobID("member backtest")
	jobs := request(member, "GET", "/jobs", nil, 200)
	if jobs["total"].(float64) != 2 || len(jobs["items"].([]any)) != 2 {
		t.Fatalf("member job leak: %v", jobs)
	}
	if int64(jobs["active_job"].(map[string]any)["id"].(float64)) != screeningID {
		t.Fatal("active job must be scoped to the member, ignoring others' running jobs")
	}
	for index, jid := range []int64{screeningID, backtestID} {
		page := request(member, "GET", fmt.Sprintf("/jobs?page=%d&page_size=1", index+1), nil, 200)
		items := page["items"].([]any)
		if page["total"].(float64) != 2 || page["total_pages"].(float64) != 2 || len(items) != 1 || int64(items[0].(map[string]any)["id"].(float64)) != jid {
			t.Fatal("member pagination or priority order incorrect", page)
		}
		detail := request(member, "GET", fmt.Sprintf("/jobs/%d", jid), nil, 200)
		if int64(detail["created_by"].(float64)) != uid {
			t.Fatal("foreign job detail exposed")
		}
		for _, action := range []string{"pause", "resume", "retry"} {
			request(member, "POST", fmt.Sprintf("/jobs/%d/control", jid), map[string]any{"action": action}, 403)
		}
	}
	for _, message := range []string{"global", "global member owner", "admin research", "admin backtest", "other research", "other backtest"} {
		jid := jobID(message)
		request(member, "GET", fmt.Sprintf("/jobs/%d", jid), nil, 404)
		request(member, "POST", fmt.Sprintf("/jobs/%d/control", jid), map[string]any{"action": "pause"}, 403)
	}
	for query, want := range map[string]float64{"kind=backtest": 1, "state=waiting": 1, "state=running": 0, "kind=datasets": 0, "q=global": 0, "q=other": 0, "q=member": 2, "state=queued&kind=screening": 0, fmt.Sprintf("created_by=%d", otherUID): 2} {
		filtered := request(member, "GET", "/jobs?"+query, nil, 200)
		if filtered["total"].(float64) != want || int64(filtered["active_job"].(map[string]any)["id"].(float64)) != screeningID {
			t.Fatal("filtered results or active job escaped member scope", query, filtered)
		}
	}
	adminJobs := request(admin, "GET", "/jobs", nil, 200)
	// The data center shows an administrator every member's research beside the global jobs.
	if adminJobs["total"].(float64) != 8 {
		t.Fatal("admin must see the global jobs and every member's research", adminJobs)
	}
	request(admin, "GET", fmt.Sprintf("/jobs/%d", jobID("global")), nil, 200)
	request(admin, "POST", fmt.Sprintf("/jobs/%d/control", jobID("global")), map[string]any{"action": "pause"}, 200)
	schedules := request(member, "GET", "/jobs/schedules", nil, 200)
	if len(schedules["items"].([]any)) != 0 || schedules["postclose_priority"] != nil {
		t.Fatal("global schedules exposed")
	}
	counts := map[string]float64{}
	for _, value := range schedules["counts"].([]any) {
		row := value.(map[string]any)
		counts[row["state"].(string)] += row["count"].(float64)
	}
	if len(counts) != 2 || counts["waiting"] != 1 || counts["queued"] != 1 {
		t.Fatal("member counters leaked other tasks or a forbidden control changed state", counts)
	}
	request(anon, "GET", "/jobs", nil, 401)
	request(anon, "GET", fmt.Sprintf("/jobs/%d", screeningID), nil, 401)
	request(anon, "GET", "/jobs/schedules", nil, 401)
	status := request(member, "GET", "/realtime/status", nil, 200)
	if _, ok := status["capabilities"]; ok {
		t.Fatal("source diagnostics exposed")
	}
	request(admin, "PUT", path, map[string]any{"role": "member", "status": "suspended", "reason": "停權測試"}, 200)
	request(member, "GET", "/auth/me", nil, 401)
	request(member, "POST", "/auth/login", login, 403)
	request(admin, "PUT", path, map[string]any{"role": "member", "status": "active", "reason": "恢復測試"}, 200)
	request(member, "POST", "/auth/login", login, 200)
	reset := request(admin, "POST", path+"/reset-link", map[string]any{"reason": "會員忘記密碼"}, 201)
	resetURL, _ := url.Parse(reset["url"].(string))
	token := strings.TrimPrefix(resetURL.Fragment, "reset-password=")
	var stored string
	if e = st.DB.QueryRow(ctx, `SELECT token_hash FROM password_resets WHERE user_id=$1 AND used_at IS NULL`, uid).Scan(&stored); e != nil {
		t.Fatal(e)
	}
	if stored == token || len(stored) != 64 {
		t.Fatal("reset token not hashed")
	}
	body := map[string]any{"token": token, "password": "replacement-password-123", "confirm_password": "replacement-password-123"}
	request(anon, "POST", "/auth/reset-password", body, 200)
	request(anon, "POST", "/auth/reset-password", body, 400)
	request(member, "GET", "/auth/me", nil, 401)
	request(member, "POST", "/auth/login", login, 401)
	login["password"] = "replacement-password-123"
	request(member, "POST", "/auth/login", login, 200)
	reset = request(admin, "POST", path+"/reset-link", map[string]any{"reason": "到期測試"}, 201)
	resetURL, _ = url.Parse(reset["url"].(string))
	body["token"] = strings.TrimPrefix(resetURL.Fragment, "reset-password=")
	exec(`UPDATE password_resets SET expires_at=now()-interval '1 second' WHERE user_id=$1`, uid)
	request(anon, "POST", "/auth/reset-password", body, 400)
	// Two admins concurrently trying to remove each other cannot remove the last active admin.
	request(admin, "PUT", path, map[string]any{"role": "admin", "status": "active", "reason": "授權測試"}, 200)
	request(member, "POST", "/auth/login", login, 200)
	var wg sync.WaitGroup
	for _, v := range []struct {
		s    *session
		path string
	}{{admin, path}, {member, aPath}} {
		wg.Add(1)
		go func(c *session, p string) {
			defer wg.Done()
			b, _ := json.Marshal(map[string]any{"role": "member", "status": "active", "reason": "並行測試"})
			req, _ := http.NewRequest("PUT", srv.URL+"/api/v1"+p, bytes.NewReader(b))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("X-CSRF-Token", c.csrf)
			resp, err := c.client.Do(req)
			if err == nil {
				resp.Body.Close()
			}
		}(v.s, v.path)
	}
	wg.Wait()
	var active int
	st.DB.QueryRow(ctx, `SELECT count(*) FROM users WHERE role='admin' AND status='active'`).Scan(&active)
	if active != 1 {
		t.Fatalf("last admin invariant: %d", active)
	}
}

func TestConfiguredOrigin(t *testing.T) {
	app := &Server{PublicOrigin: "https://research.example"}
	req := httptest.NewRequest("POST", "https://research.example/api/v1/auth/login", nil)
	if !app.validHost(req) || app.origin(req) != "https://research.example" {
		t.Fatal("configured origin rejected")
	}
	req.Host = "attacker.example"
	if app.validHost(req) {
		t.Fatal("unexpected host accepted")
	}
	app.PublicOrigin = "https://research.example/path"
	req.Host = "research.example"
	if app.validHost(req) {
		t.Fatal("invalid origin accepted")
	}
}
