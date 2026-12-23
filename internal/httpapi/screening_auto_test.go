package httpapi

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/xuri/excelize/v2"
	"twstock/internal/notify"
	"twstock/internal/realtime"
	"twstock/internal/research"
	"twstock/internal/store"
)

// autoScreenMarket is forty stocks from Monday 12-14 to Tuesday 12-22, whose
// evening import has brought the 22nd's prices; 主力 is still coming.
func autoScreenMarket(t *testing.T, f *recoveryFixture) {
	t.Helper()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) SELECT (9000+n)::text,'示範'||n,'twse','stock','2020-01-01' FROM generate_series(1,40) n;
	INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow FROM d)<6,'test' FROM generate_series('2026-12-14'::date,'2026-12-22','1 day') d;
	INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision) SELECT i.symbol,c.date,right(i.symbol,2)::int,60,1,right(i.symbol,2)::int,1000000,50000000,1,'twse','test',1 FROM instruments i,calendar c WHERE c.is_open AND i.symbol BETWEEN '9001' AND '9040';
	INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) SELECT symbol,date,20000,10000,15,'test',1 FROM prices WHERE date<'2026-12-22' OR symbol<='9038';
	INSERT INTO postclose_days(day,starts_at) VALUES('2026-12-22','2026-12-22 15:10+08');
	INSERT INTO postclose_releases(day,source,dataset,name,due_at,dispatched_at) VALUES('2026-12-22','stock','TaiwanStockPrice','日行情','2026-12-22 17:40+08','2026-12-22 17:40+08'),
	 ('2026-12-22','chips','chip-market-daily','籌碼','2026-12-22 19:00+08','2026-12-22 19:00+08');
	INSERT INTO jobs(kind,state,params) VALUES('datasets','running','{"purpose":"chip-market-daily","end":"2026-12-22"}');
	INSERT INTO dataset_schedule_runs(dataset,target_date,due_at,state,finished_at) VALUES('TaiwanStockPrice','2026-12-22','2026-12-22 17:40+08','completed','2026-12-22 17:42+08');`)
}

func TestScreeningAuto(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	autoScreenMarket(t, f)
	ctx := context.Background()
	db := f.app.S.DB
	call := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if status != want {
			t.Fatalf("%s %s: %d %v", method, path, status, out)
		}
		return out
	}
	// The member's Telegram chat and Discord channel.
	siteToken := "1111111:" + strings.Repeat("S", 35)
	stand := &chatStandIn{tokens: map[string]bool{siteToken: true}, updates: map[string][]map[string]any{}, sent: map[string][]map[string]any{},
		hooks: map[string][]map[string]any{}, blocked: map[string]bool{}, deadHook: "/404000000/"}
	srv := httptest.NewServer(stand)
	defer srv.Close()
	messenger := &notify.Messenger{TelegramAPI: srv.URL, DiscordAPI: srv.URL, Vault: f.app.Vault, Origin: "https://stock.example", Client: srv.Client()}
	f.app.NotifyMessenger = messenger
	call("PUT", "/notify/telegram-bot", map[string]any{"token": siteToken}, 200)
	f.sql(t, `INSERT INTO notify_channels(user_id,kind,via,label,target,hint,fingerprint) VALUES($1,'telegram','site','Telegram・小明','5551','','a')`, f.uid)
	hookPath := "/api/webhooks/123456789012345678/" + strings.Repeat("H", 68)
	call("POST", "/notify/channels/discord", map[string]any{"url": srv.URL + hookPath}, 201)

	template := func(name string, change map[string]any) string {
		t.Helper()
		definition := map[string]any{"markets": []string{"twse"}, "symbols": []string{}, "include_etf": false, "watch_only": false, "sort": map[string]any{"field": "close"}, "descending": true,
			"condition": map[string]any{"op": "and", "children": []any{map[string]any{"op": "gt", "left": map[string]any{"field": "broker_net"}, "right": map[string]any{"value": 0}},
				map[string]any{"op": "gt", "left": map[string]any{"field": "close"}, "right": map[string]any{"value": 10}}}}}
		for k, v := range change {
			definition[k] = v
		}
		return jsonNumber(call("POST", "/screeners", map[string]any{"name": name, "definition": definition}, 200)["id"].(float64))
	}
	on := map[string]any{"enabled": true, "channels": []string{"discord", "telegram"}}
	names := func(out map[string]any) string {
		parts := []string{}
		for _, x := range out["sources"].([]any) {
			s := x.(map[string]any)
			parts = append(parts, s["id"].(string)+"@"+s["usual"].(string))
		}
		return strings.Join(parts, " ")
	}

	id := template("主力<集中>/度", nil)
	out := call("GET", "/screeners/"+id+"/auto", nil, 200)
	if out["enabled"] != false || !reflect.DeepEqual(out["channels"], []any{"telegram", "discord"}) || out["problem"] != "" || out["last"] != nil || !strings.HasPrefix(names(out), "price@") || !strings.Contains(names(out), " broker@") {
		t.Fatal(out)
	}
	call("PUT", "/screeners/"+id+"/auto", map[string]any{"enabled": true, "channels": []string{}}, 400)
	call("PUT", "/screeners/"+id+"/auto", map[string]any{"enabled": true, "channels": []string{"line"}}, 400)
	call("PUT", "/screeners/999999/auto", on, 404)
	minute := template("盤中", map[string]any{"condition": map[string]any{"op": "gt", "left": map[string]any{"field": "intraday_price", "at": "10:00"}, "right": map[string]any{"value": 10}}})
	if out = call("PUT", "/screeners/"+minute+"/auto", on, 400); !strings.Contains(out["error"].(string), "盤中價") {
		t.Fatal(out)
	}
	if out = call("PUT", "/screeners/"+id+"/auto", on, 200); out["enabled"] != true || !reflect.DeepEqual(out["channels"], []any{"telegram", "discord"}) {
		t.Fatal(out)
	}
	for _, item := range call("GET", "/screeners", nil, 200)["items"].([]any) {
		if x := item.(map[string]any); x["auto"] != (jsonNumber(x["id"].(float64)) == id) {
			t.Fatal(x["name"], x["auto"])
		}
	}
	// Five of a member at most.
	extra := []string{}
	for n := range 5 {
		extra = append(extra, template(fmt.Sprint("多的", n), nil))
	}
	for n, x := range extra {
		if n < 4 {
			call("PUT", "/screeners/"+x+"/auto", on, 200)
		} else if out = call("PUT", "/screeners/"+x+"/auto", on, 409); !strings.Contains(out["error"].(string), "最多 5 個") {
			t.Fatal(out)
		}
	}
	for _, x := range extra {
		call("PUT", "/screeners/"+x+"/auto", map[string]any{"enabled": false, "channels": []string{"browser"}}, 200)
	}

	at := func(clock string) time.Time {
		v, err := time.ParseInLocation("2006-01-02 15:04", clock, realtime.Taipei)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	told := []notify.Delivery{}
	deliver := func(ctx context.Context, d notify.Delivery) (notify.Delivery, error) {
		d, err := notify.Deliver(ctx, f.app.S, nil, messenger, d)
		told = append(told, d)
		return d, err
	}
	// A new worker each time: what it remembers must not matter.
	look := func(clock string) []notify.Delivery {
		t.Helper()
		told = nil
		if err := (&notify.Worker{S: f.app.S}).AutoScreens(ctx, at(clock), deliver); err != nil {
			t.Fatal(err)
		}
		return told
	}
	again := func(id string) {
		f.sql(t, `UPDATE screening_auto SET last_date='2026-12-21',last_state='' WHERE screener_id=$1::bigint`, id)
	}
	again(id)

	// 主力 has 38 of 40 stocks, enough to count as in, but its import is not over.
	if got := look("2026-12-22 20:10"); len(got) != 0 {
		t.Fatal("started during the import", got)
	}
	f.sql(t, `UPDATE jobs SET state='completed' WHERE params->>'purpose'='chip-market-daily'`)
	// Before the afternoon the newest day is still the 21st, done with.
	if got := look("2026-12-22 11:00"); len(got) != 0 {
		t.Fatal(got)
	}
	got := look("2026-12-22 20:34")
	if len(got) != 1 || got[0].Title != "開始選股：主力<集中>/度" || got[0].Body != "12/22 的資料已更新完畢（日行情、主力買賣超），共 40 檔。" || got[0].Task.Stage != notify.StageStarted || got[0].Sent != 2 || got[0].Failed != 0 {
		t.Fatalf("%+v", got)
	}
	run := got[0].Task.Run
	if again := look("2026-12-22 20:35"); len(again) != 0 {
		t.Fatal("started twice", again)
	}
	var job int64
	if err := db.QueryRow(ctx, `UPDATE jobs SET state='running' WHERE kind='screening' AND state='queued' RETURNING id`).Scan(&job); err != nil {
		t.Fatal(err)
	}
	if err := (research.ScreenWorker{S: f.app.S}).Step(ctx, job, run); err != nil {
		t.Fatal(err)
	}

	// Done: told at once, however short it was, with the page's own Excel.
	finish := func() notify.Delivery {
		t.Helper()
		told = nil
		if err := notify.Tasks(ctx, f.app.S, deliver); err != nil {
			t.Fatal(err)
		}
		if len(told) != 1 {
			t.Fatalf("%+v", told)
		}
		return told[0]
	}
	d := finish()
	if d.Title != "選股完成：主力<集中>/度" || !strings.HasPrefix(d.Body, "12/22 符合 28 檔（共 40 檔）：9038 示範38、9037 示範37、9036 示範36…，用時 ") || d.Task.Stage != "" || d.Sent != 2 {
		t.Fatalf("%+v", d)
	}
	chat, posts := stand.messages("5551"), stand.posts(hookPath)
	last, post := chat[len(chat)-1], posts[len(posts)-1]
	if len(chat) != 2 || len(posts) != 2 || last["file_field"] != "document" || last["file_name"] != "主力_集中__度_2026-12-22.xlsx" || !strings.Contains(last["caption"].(string), "<b>選股完成：主力&lt;集中&gt;/度</b>") ||
		post["file_field"] != "files[0]" || post["file_name"] != last["file_name"] || !strings.Contains(post["embeds"].([]any)[0].(map[string]any)["title"].(string), "選股完成") {
		t.Fatal(last["file_name"], last["caption"], post)
	}
	cells := func(data []byte) [][]string {
		t.Helper()
		book, err := excelize.OpenReader(bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		defer book.Close()
		rows, err := book.GetRows("選股結果")
		if err != nil {
			t.Fatal(err)
		}
		return rows
	}
	request, _ := http.NewRequest("GET", f.srv.URL+"/api/v1/screening-runs/"+jsonNumber(float64(run))+"/export?format=xlsx", nil)
	response, err := f.client.client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	page, _ := io.ReadAll(response.Body)
	response.Body.Close()
	sent := cells(last["file"].([]byte))
	if len(sent) != 29 || sent[1][0] != "9038" || sent[28][0] != "9011" || !reflect.DeepEqual(sent, cells(page)) || !bytes.Equal(last["file"].([]byte), post["file"].([]byte)) {
		t.Fatal("the message's file is not the page's", len(sent), sent[1])
	}
	out = call("GET", "/screeners/"+id+"/auto", nil, 200)
	if x := out["last"].(map[string]any); x["date"] != "2026-12-22" || x["state"] != "run" || x["run"] != float64(run) || x["run_state"] != "completed" || x["matched"] != 28. {
		t.Fatal(out)
	}
	if x := call("GET", "/screening-runs", nil, 200)["items"].([]any)[0].(map[string]any); x["auto"] != true || x["name"] != "主力<集中>/度" {
		t.Fatal(x)
	}
	if x := call("GET", "/screening-runs/"+jsonNumber(float64(run)), nil, 200); x["auto"] != true || x["auto_channels"] != nil {
		t.Fatal(x)
	}

	// A file the services refuse does not keep the message back.
	restart := func(name string) notify.Delivery {
		t.Helper()
		again(id)
		if got := look("2026-12-22 20:40"); len(got) != 1 || got[0].Task.Stage != notify.StageStarted {
			t.Fatalf("%s: %+v", name, got)
		}
		f.sql(t, `UPDATE jobs SET state='running' WHERE kind='screening' AND state='queued'`)
		if err := db.QueryRow(ctx, `SELECT id FROM jobs WHERE kind='screening' AND state='running'`).Scan(&job); err != nil {
			t.Fatal(err)
		}
		if err := (research.ScreenWorker{S: f.app.S}).Step(ctx, job, told[0].Task.Run); err != nil {
			t.Fatal(err)
		}
		return finish()
	}
	stand.refuseFiles = 413
	d = restart("refused")
	chat, posts = stand.messages("5551"), stand.posts(hookPath)
	last, post = chat[len(chat)-1], posts[len(posts)-1]
	if d.Sent != 2 || last["file"] != nil || !strings.Contains(last["text"].(string), "Excel 檔案沒有附上，請到網站下載。") || !strings.Contains(post["embeds"].([]any)[0].(map[string]any)["description"].(string), "Excel 檔案沒有附上") {
		t.Fatal(d, last, post)
	}
	stand.refuseFiles = 0
	// Nothing matched: told, without a file.
	f.sql(t, `UPDATE screeners SET definition=jsonb_set(definition,'{condition,children,1,right,value}','999') WHERE id=$1::bigint`, id)
	d = restart("nothing")
	chat = stand.messages("5551")
	if !strings.HasPrefix(d.Body, "12/22 符合 0 檔（共 40 檔），用時 ") || chat[len(chat)-1]["file"] != nil || strings.Contains(chat[len(chat)-1]["text"].(string), "沒有附上") {
		t.Fatal(d.Body, chat[len(chat)-1])
	}

	// What a member can mend is told once: a watchlist group that is gone.
	f.sql(t, `UPDATE screeners SET definition=definition||'{"watch_only":true,"watch_group_ids":[987654]}' WHERE id=$1::bigint`, id)
	again(id)
	runs := f.count(t, `SELECT count(*) FROM screening_runs`)
	got = look("2026-12-22 21:00")
	if len(got) != 1 || got[0].Title != "沒有自動選股：主力<集中>/度" || !strings.Contains(got[0].Body, "自選群組已經不在") || got[0].Task.Stage != notify.StageSkipped || got[0].Task.Run != 0 || jsonNumber(float64(got[0].Task.Screener)) != id {
		t.Fatalf("%+v", got)
	}
	if len(look("2026-12-22 21:01")) != 0 || f.count(t, `SELECT count(*) FROM screening_runs`) != runs {
		t.Fatal("a refused start left something behind")
	}
	f.sql(t, `UPDATE screeners SET definition=definition-'watch_group_ids'||'{"watch_only":false}' WHERE id=$1::bigint`, id)

	// Not all in by the morning after: no run, and what was missing.
	again(id)
	f.sql(t, `DELETE FROM broker_daily WHERE date='2026-12-22' AND symbol>'9010'`)
	if got = look("2026-12-23 08:29"); len(got) != 0 {
		t.Fatal(got)
	}
	got = look("2026-12-23 08:30")
	if len(got) != 1 || got[0].Body != "12/22 的資料到隔天 08:30 還沒有到齊，所以沒有執行：主力買賣超 10／40 檔。資料補齊後，可以到快速選股按「開始選股」。" {
		t.Fatalf("%+v", got)
	}
	if x := call("GET", "/screeners/"+id+"/auto", nil, 200)["last"].(map[string]any); x["state"] != "missing" || x["note"] != "主力買賣超 10／40 檔" || x["run"] != nil {
		t.Fatal(x)
	}
	// Turned off, or its member stopped: left alone.
	again(id)
	f.sql(t, `UPDATE users SET status='suspended' WHERE id=$1`, f.uid)
	if got = look("2026-12-23 08:31"); len(got) != 0 {
		t.Fatal(got)
	}
	f.sql(t, `UPDATE users SET status='active' WHERE id=$1`, f.uid)
	call("PUT", "/screeners/"+id+"/auto", map[string]any{"enabled": false, "channels": []string{"browser"}}, 200)
	if got = look("2026-12-23 08:31"); len(got) != 0 {
		t.Fatal(got)
	}

	// Turned on when the newest day is all in: from the next one on.
	day, _, err := notify.AutoDay(ctx, f.app.S, store.TaipeiNow())
	if err != nil || day == "" {
		t.Fatal(day, err)
	}
	f.sql(t, `INSERT INTO calendar(market,date,is_open,source) VALUES('all',$1::date,true,'test') ON CONFLICT DO NOTHING`, day)
	f.sql(t, `INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision) SELECT symbol,$1::date,50,51,49,50,1000000,50000000,1,'twse','test',1 FROM instruments WHERE symbol BETWEEN '9001' AND '9040' ON CONFLICT DO NOTHING`, day)
	f.sql(t, `INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) SELECT symbol,date,20000,10000,15,'test',1 FROM prices WHERE date=$1::date ON CONFLICT DO NOTHING`, day)
	fresh := template("今天才開", nil)
	out = call("PUT", "/screeners/"+fresh+"/auto", on, 200)
	if x, _ := out["last"].(map[string]any); x == nil || x["state"] != "before" || x["date"] != day {
		t.Fatal(out, day)
	}
	// A day it ran on stays that day's run when it is turned off and on.
	f.sql(t, `UPDATE screening_auto SET last_state='run',last_run_id=$2 WHERE screener_id=$1::bigint`, fresh, run)
	call("PUT", "/screeners/"+fresh+"/auto", map[string]any{"enabled": false, "channels": []string{"browser"}}, 200)
	if x := call("PUT", "/screeners/"+fresh+"/auto", on, 200)["last"].(map[string]any); x["state"] != "run" || x["run"] != float64(run) {
		t.Fatal(x)
	}
	// Its template gone, so is the choice; its runs stay.
	call("DELETE", "/screeners/"+fresh, nil, 200)
	if f.count(t, `SELECT count(*) FROM screening_auto WHERE screener_id=$1::bigint`, fresh) != 0 || f.count(t, `SELECT count(*) FROM screening_runs WHERE id=$1`, run) != 1 {
		t.Fatal("left behind")
	}
	// A run the member starts is not one of these.
	manual := call("POST", "/screening-runs", map[string]any{"definition": map[string]any{"markets": []string{"twse"}, "sort": map[string]any{"field": "close"}, "descending": true,
		"condition": map[string]any{"op": "gt", "left": map[string]any{"field": "close"}, "right": map[string]any{"value": 10}}}, "name": "手動"}, 202)
	if f.count(t, `SELECT count(*) FROM screening_runs WHERE id=$1 AND auto_channels IS NULL AND name='手動'`, int64(manual["id"].(float64))) != 1 {
		t.Fatal(manual)
	}
}

// A holiday and the days around it: which day is the newest, until when.
func TestAutoDay(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO market_holidays(date,description) VALUES('2026-12-25','行憲紀念日')`)
	for clock, want := range map[string]string{"2026-12-22 13:59": "2026-12-21 2026-12-22 08:30", "2026-12-22 14:00": "2026-12-22 2026-12-23 08:30", "2026-12-23 03:00": "2026-12-22 2026-12-23 08:30",
		"2026-12-25 20:00": "2026-12-24 2026-12-25 08:30", "2026-12-27 20:00": "2026-12-24 2026-12-25 08:30", "2026-12-28 15:00": "2026-12-28 2026-12-29 08:30"} {
		now, _ := time.ParseInLocation("2006-01-02 15:04", clock, realtime.Taipei)
		day, deadline, err := notify.AutoDay(context.Background(), f.app.S, now)
		if got := day + " " + deadline.Format("2006-01-02 15:04"); err != nil || got != want {
			t.Error(clock, got, want, err)
		}
	}
}
