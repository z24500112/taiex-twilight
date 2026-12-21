package httpapi

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"twstock/internal/notify"
	"twstock/internal/realtime"
	"twstock/internal/webpush"
)

// pushInbox is a push service: it keeps what each endpoint received and
// answers 410 for the endpoints under /gone/.
type pushInbox struct {
	mu   sync.Mutex
	got  map[string][][]byte
	auth []string
}

func (p *pushInbox) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	p.mu.Lock()
	p.got[r.URL.Path] = append(p.got[r.URL.Path], body)
	p.auth = append(p.auth, r.Header.Get("Authorization"))
	p.mu.Unlock()
	if strings.HasPrefix(r.URL.Path, "/gone/") {
		w.WriteHeader(http.StatusGone)
		return
	}
	w.WriteHeader(http.StatusCreated)
}

func (p *pushInbox) messages(path string) [][]byte {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.got[path]
}

type testBrowser struct {
	key  *ecdh.PrivateKey
	auth []byte
	body map[string]any
}

func newTestBrowser(t *testing.T, endpoint, label string) testBrowser {
	t.Helper()
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	auth := make([]byte, 16)
	rand.Read(auth)
	b64 := base64.RawURLEncoding
	return testBrowser{key, auth, map[string]any{"endpoint": endpoint, "p256dh": b64.EncodeToString(key.PublicKey().Bytes()), "auth": b64.EncodeToString(auth), "label": label}}
}

func (b testBrowser) open(t *testing.T, message []byte) map[string]any {
	t.Helper()
	plain, err := webpush.Decrypt(b.key, b.auth, message)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(plain, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestNotifyRulesScanAndPush(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	pineNotifyMarket(t, f)
	ctx := context.Background()
	call := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if status != want {
			t.Fatalf("%s %s: %d %v", method, path, status, out)
		}
		return out
	}
	inbox := &pushInbox{got: map[string][][]byte{}}
	pushSrv := httptest.NewTLSServer(inbox)
	defer pushSrv.Close()
	sender, err := notify.NewSender(ctx, f.app.S, f.app.Vault, f.app.PublicOrigin)
	if err != nil {
		t.Fatal(err)
	}
	sender.Client = pushSrv.Client()
	f.app.notifySender = sender

	list := call("GET", "/notify/rules", nil, 200)
	if len(list["items"].([]any)) != 0 || list["limits"].(map[string]any)["enabled"] != float64(notify.MaxEnabled) || list["service"].(map[string]any)["alive"] != false {
		t.Fatal(list)
	}
	scope := map[string]any{"markets": []string{"twse"}, "symbols": []string{}, "include_etf": false, "watch_only": false}
	definition := func(cond map[string]any) map[string]any {
		d := map[string]any{"sort": map[string]any{"field": "change_rate"}, "descending": true, "condition": cond}
		for k, v := range scope {
			d[k] = v
		}
		return d
	}
	jump := map[string]any{"op": "gt", "left": map[string]any{"field": "change_rate"}, "right": map[string]any{"value": 0.05}}
	rule := func(change map[string]any) map[string]any {
		body := map[string]any{"name": "急漲", "enabled": true, "definition": definition(jump), "interval_minutes": 5, "start_time": "09:00", "end_time": "13:30",
			"title_template": "{規則名稱}", "body_template": "{時間} 新符合 {檔數} 檔：{名單}"}
		for k, v := range change {
			body[k] = v
		}
		return body
	}
	for name, bad := range map[string]map[string]any{
		"an interval of 2":       rule(map[string]any{"interval_minutes": 2}),
		"a window after 13:30":   rule(map[string]any{"end_time": "13:31"}),
		"a start after the end":  rule(map[string]any{"start_time": "11:00", "end_time": "10:00"}),
		"an unknown placeholder": rule(map[string]any{"body_template": "{股價}"}),
		"an empty name":          rule(map[string]any{"name": " "}),
		"a Pine indicator":       rule(map[string]any{"definition": map[string]any{"markets": []string{"twse"}, "symbols": []string{}, "condition": jump, "sort": map[string]any{"field": "amount"}, "pine": map[string]any{"script_id": 1, "timeframe": "1D", "bars": 500}}}),
	} {
		if status, out := otpHTTP(t, f.client, f.srv.URL, "POST", "/notify/rules", bad); status != 400 {
			t.Fatalf("%s: %d %v", name, status, out)
		}
	}
	created := call("POST", "/notify/rules", rule(nil), 201)
	ruleID := int64(created["id"].(float64))
	for i := 1; i < notify.MaxEnabled; i++ {
		call("POST", "/notify/rules", rule(map[string]any{"name": "其他", "enabled": false}), 201)
	}
	// Every other one switched on, then one more is refused.
	rows := call("GET", "/notify/rules", nil, 200)["items"].([]any)
	for _, item := range rows[1:] {
		id := item.(map[string]any)["id"].(float64)
		call("PUT", "/notify/rules/"+jsonNumber(id), rule(map[string]any{"name": "其他", "enabled": true, "start_time": "13:00"}), 200)
	}
	if status, out := otpHTTP(t, f.client, f.srv.URL, "POST", "/notify/rules", rule(map[string]any{"name": "第六條"})); status != 409 {
		t.Fatalf("a sixth enabled rule: %d %v", status, out)
	}
	if count := call("POST", "/notify/universe", map[string]any{"definition": definition(jump)}, 200); count["total"] != 2.0 {
		t.Fatal(count)
	}

	// The browsers.
	key := call("GET", "/notify/key", nil, 200)
	if again := call("GET", "/notify/key", nil, 200); again["public_key"] != key["public_key"] || len(key["public_key"].(string)) != 87 {
		t.Fatalf("keys %v %v", key, again)
	}
	if status, _ := otpHTTP(t, f.client, f.srv.URL, "POST", "/notify/test", nil); status != 409 {
		t.Fatal("a test push without a browser")
	}
	desk := newTestBrowser(t, pushSrv.URL+"/push/desk", "Windows Chrome")
	gone := newTestBrowser(t, pushSrv.URL+"/gone/old", "舊筆電")
	call("POST", "/notify/subscriptions", desk.body, 201)
	call("POST", "/notify/subscriptions", desk.body, 201) // the same browser again
	if status, _ := otpHTTP(t, f.client, f.srv.URL, "POST", "/notify/subscriptions", map[string]any{"endpoint": "http://insecure.example/x", "p256dh": desk.body["p256dh"], "auth": desk.body["auth"]}); status != 400 {
		t.Fatal("an http endpoint was accepted")
	}
	if n := len(call("GET", "/notify/subscriptions", nil, 200)["items"].([]any)); n != 1 {
		t.Fatalf("%d browsers", n)
	}
	test := call("POST", "/notify/test", nil, 200)
	if test["sent"] != 1.0 || test["failed"] != 0.0 {
		t.Fatal(test)
	}
	if got := desk.open(t, inbox.messages("/push/desk")[0]); got["title"] != "測試通知" || !strings.HasPrefix(got["url"].(string), "/?notify_delivery=") || got["tag"] != "notify-test" {
		t.Fatal(got)
	}
	if !strings.HasPrefix(inbox.auth[0], "vapid t=") || !strings.HasSuffix(inbox.auth[0], ", k="+key["public_key"].(string)) {
		t.Fatal(inbox.auth[0])
	}
	call("POST", "/notify/subscriptions", gone.body, 201)

	// The session of 2026-03-03: 2330 jumps 8% by 10:00.
	var prev2330, prev2317 float64
	if err := f.app.S.DB.QueryRow(ctx, `SELECT max(close) FILTER (WHERE symbol='2330'),max(close) FILTER (WHERE symbol='2317') FROM prices WHERE date='2026-03-02'`).Scan(&prev2330, &prev2317); err != nil {
		t.Fatal(err)
	}
	quote := func(symbol, name string, prev, close float64, at time.Time) {
		t.Helper()
		f.sql(t, `INSERT INTO realtime_quotes(symbol,trading_date,source_time,fetched_at,payload) VALUES($1,'2026-03-03',$2,$2,
			jsonb_build_object('symbol',$1::text,'name',$3::text,'market','twse','kind','stock','trading_date','2026-03-03','source_time',$2::timestamptz,
			'open',$4::float8,'high',greatest($4::float8,$5::float8),'low',least($4::float8,$5::float8),'close',$5::float8,'change',$5::float8-$4::float8,
			'total_volume',5000000,'total_amount',$5::float8*5000000))
			ON CONFLICT (symbol) DO UPDATE SET trading_date=excluded.trading_date,source_time=excluded.source_time,fetched_at=excluded.fetched_at,payload=excluded.payload`,
			symbol, at, name, prev, close)
	}
	at := func(clock string) time.Time {
		t, _ := time.ParseInLocation("2006-01-02 15:04:05", "2026-03-03 "+clock, realtime.Taipei)
		return t
	}
	quote("2330", "台積電", prev2330, prev2330*1.08, at("10:00:00"))
	quote("2317", "鴻海", prev2317, prev2317, at("10:00:00"))
	worker := &notify.Worker{S: f.app.S, Vault: f.app.Vault, Sender: sender, Parallel: 2}
	scans, err := worker.Tick(ctx, at("10:00:05"))
	if err != nil {
		t.Fatal(err)
	}
	if len(scans) != 1 || scans[0].Rule != ruleID || scans[0].Total != 2 || scans[0].Matched != 1 || scans[0].New != 1 || scans[0].Delivery == 0 {
		t.Fatalf("10:00 scans %+v", scans)
	}
	first := desk.open(t, inbox.messages("/push/desk")[1])
	if first["title"] != "急漲" || first["body"] != "10:00 新符合 1 檔：2330 台積電" || first["tag"] != "notify-rule-"+jsonNumber(float64(ruleID)) {
		t.Fatal(first)
	}
	if scans, _ := worker.Tick(ctx, at("10:01:05")); len(scans) != 0 {
		t.Fatalf("10:01 is not a 5-minute mark: %+v", scans)
	}
	// By 10:05 2317 jumps too; 2330 was told about already.
	quote("2330", "台積電", prev2330, prev2330*1.09, at("10:05:00"))
	quote("2317", "鴻海", prev2317, prev2317*1.09, at("10:05:00"))
	scans, err = worker.Tick(ctx, at("10:05:05"))
	if err != nil || len(scans) != 1 || scans[0].Matched != 2 || scans[0].New != 1 {
		t.Fatalf("10:05 scans %+v %v", scans, err)
	}
	if again, _ := worker.Tick(ctx, at("10:05:40")); len(again) != 0 {
		t.Fatalf("the same minute scanned twice: %+v", again)
	}
	second := desk.open(t, inbox.messages("/push/desk")[2])
	if second["body"] != "10:05 新符合 1 檔：2317 鴻海" {
		t.Fatal(second)
	}
	if len(inbox.messages("/gone/old")) != 1 {
		t.Fatal("the old laptop was not tried")
	}
	var disabled bool
	if err := f.app.S.DB.QueryRow(ctx, `SELECT disabled_at IS NOT NULL FROM notify_subscriptions WHERE endpoint=$1`, gone.body["endpoint"]).Scan(&disabled); err != nil || !disabled {
		t.Fatalf("a 410 browser stays enabled: %v", err)
	}
	// No quote since 10:05: at 10:10 the collector has stopped.
	scans, err = worker.Tick(ctx, at("10:10:05"))
	if err != nil || len(scans) != 1 || !strings.HasPrefix(scans[0].Note, "即時報價暫停") || scans[0].Delivery != 0 {
		t.Fatalf("stale scans %+v %v", scans, err)
	}
	// Outside the session and on a closed day nothing scans.
	if scans, _ := worker.Tick(ctx, at("13:35:00")); len(scans) != 0 {
		t.Fatal("scanned after the close")
	}
	f.sql(t, `UPDATE calendar SET is_open=false WHERE date='2026-03-03'`)
	if scans, _ := worker.Tick(ctx, at("10:15:05")); len(scans) != 0 {
		t.Fatal("scanned a closed day")
	}
	f.sql(t, `UPDATE calendar SET is_open=true WHERE date='2026-03-03'`)

	// What the page reads.
	rule1 := call("GET", "/notify/rules", nil, 200)["items"].([]any)[0].(map[string]any)
	if rule1["today_hits"] != 0.0 && rule1["last_scan_note"] == "" {
		t.Fatal(rule1)
	}
	deliveries := call("GET", "/notify/deliveries", nil, 200)
	items := deliveries["items"].([]any)
	if len(items) != 3 || items[0].(map[string]any)["count"] != 1.0 {
		t.Fatal(deliveries)
	}
	detail := call("GET", "/notify/deliveries/"+jsonNumber(items[1].(map[string]any)["id"].(float64)), nil, 200)
	symbols := detail["symbols"].([]any)
	// The old laptop took the 10:00 push with a 410 and was switched off.
	if len(symbols) != 1 || symbols[0].(map[string]any)["symbol"] != "2330" || detail["sent"] != 1.0 || detail["failed"] != 1.0 || len(detail["results"].([]any)) != 2 {
		t.Fatal(detail)
	}
	if status, _ := otpHTTP(t, f.client, f.srv.URL, "GET", "/notify/deliveries/999999", nil); status != 404 {
		t.Fatal("a delivery that is not there")
	}
	// 通知歷史 marks pushes read (user, 2026-12-21): one, then all; the top
	// bar's count is the unread ones.
	unread := func() any { return call("GET", "/notify/deliveries?summary=1", nil, 200)["unread"] }
	if deliveries["unread"] != 3.0 || unread() != 3.0 || items[0].(map[string]any)["read_at"] != nil {
		t.Fatal(deliveries)
	}
	if out := call("POST", "/notify/deliveries/read", map[string]any{"ids": []float64{items[0].(map[string]any)["id"].(float64)}}, 200); out["unread"] != 2.0 {
		t.Fatal(out)
	}
	if read := call("GET", "/notify/deliveries", nil, 200)["items"].([]any); read[0].(map[string]any)["read_at"] == nil || read[1].(map[string]any)["read_at"] != nil {
		t.Fatal(read)
	}
	call("POST", "/notify/deliveries/read", map[string]any{}, 400)
	if out := call("POST", "/notify/deliveries/read", map[string]any{"all": true}, 200); out["unread"] != 0.0 || unread() != 0.0 {
		t.Fatal(out)
	}
	var hits int
	f.app.S.DB.QueryRow(ctx, `SELECT count(*) FROM notify_hits WHERE rule_id=$1 AND date='2026-03-03' AND delivery_id IS NOT NULL`, ruleID).Scan(&hits)
	if hits != 2 {
		t.Fatalf("%d hits recorded", hits)
	}
	call("DELETE", "/notify/rules/"+jsonNumber(float64(ruleID)), nil, 200)
	if status, _ := otpHTTP(t, f.client, f.srv.URL, "DELETE", "/notify/rules/"+jsonNumber(float64(ruleID)), nil); status != 404 {
		t.Fatal("deleted twice")
	}
}

func jsonNumber(v float64) string {
	b, _ := json.Marshal(v)
	return string(b)
}
