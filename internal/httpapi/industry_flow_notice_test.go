package httpapi

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/xuri/excelize/v2"
	"twstock/internal/industryflow"
	"twstock/internal/notify"
	"twstock/internal/realtime"
)

// flowMarket is three industries of a stock each over thirty days up to
// 2026-12-24. The institutions buy the chip maker on the last three days, the
// steel maker on the last six, and sell the shipper; the brokers the other
// way round, but for the last day's, which are not in.
func flowMarket(t *testing.T, f *recoveryFixture) (sync func()) {
	t.Helper()
	const today = "2026-12-24"
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,industry) VALUES('9001','甲','twse','stock','半導體業'),('9002','乙','tpex','stock','鋼鐵工業'),('9003','丙','twse','stock','航運業')`)
	f.sql(t, `INSERT INTO shares(symbol,date,issued,source,revision) SELECT s,'2026-10-01',100000000,'test',1 FROM unnest(array['9001','9002','9003']) s`)
	f.sql(t, `INSERT INTO calendar(market,date,is_open,source) SELECT 'all',$1::date-n,true,'test' FROM generate_series(0,29) n`, today)
	f.sql(t, `INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision)
		SELECT s,$1::date-n,101,101,101,101,10000000,1010000000,1,CASE s WHEN '9002' THEN 'tpex' ELSE 'twse' END,'test',1 FROM generate_series(0,29) n,unnest(array['9001','9002','9003']) s`, today)
	f.sql(t, `INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision)
		SELECT symbol,date,CASE WHEN symbol='9001' AND date>$1::date-3 OR symbol='9002' AND date>$1::date-6 THEN 2000000 ELSE 0 END,1000000,0,0,0,0,'test',1 FROM prices`, today)
	f.sql(t, `INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision)
		SELECT symbol,date,CASE WHEN symbol='9003' THEN 3000000 ELSE 0 END,1000000,15,'test',1 FROM prices WHERE date<$1::date`, today)
	sync = func() {
		t.Helper()
		if err := industryflow.SyncNow(context.Background(), f.app.S, today, time.Minute); err != nil {
			t.Fatal(err)
		}
	}
	sync()
	return sync
}

// 產業連續流入: off until it is asked for, told once a day of the industries
// that reach the number of days, once the day's figures are in.
func TestNotifyIndustryStreaks(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	ctx := context.Background()
	sync := flowMarket(t, f)
	worker := &notify.Worker{S: f.app.S}
	look := func(clock string) []notify.Delivery {
		t.Helper()
		now, err := time.ParseInLocation("2006-01-02 15:04", clock, realtime.Taipei)
		if err != nil {
			t.Fatal(err)
		}
		told := []notify.Delivery{}
		if err = worker.IndustryStreaks(ctx, now, func(ctx context.Context, d notify.Delivery) (notify.Delivery, error) {
			d, err := notify.Deliver(ctx, f.app.S, nil, nil, d)
			told = append(told, d)
			return d, err
		}); err != nil {
			t.Fatal(err)
		}
		return told
	}
	again := func() { f.sql(t, `DELETE FROM industry_flow_notices`) }
	choose := func(want int, change map[string]any) map[string]any {
		t.Helper()
		body := map[string]any{"end": true, "channels": []string{"browser"}, "min_seconds": 0, "flow_measure": "inst", "flow_days": 3}
		for k, v := range change {
			body[k] = v
		}
		status, out := otpHTTP(t, f.client, f.srv.URL, "PUT", "/notify/tasks/industry_flow", body)
		if status != want {
			t.Fatal(status, out)
		}
		return out
	}
	body := func(got []notify.Delivery, title string, parts ...string) {
		t.Helper()
		if len(got) != 1 || got[0].Title != title || got[0].Task == nil || got[0].Task.Kind != "industry_flow" || got[0].Task.Date != "2026-12-24" {
			t.Fatalf("%+v", got)
		}
		if got[0].Body != strings.Join(parts, "\n") {
			t.Fatalf("%q\n%q", got[0].Body, strings.Join(parts, "\n"))
		}
	}
	const estimate = "金額是買賣超股數乘以當日均價的估算，僅供參考。"

	// Off at first, and stays so for who never chose.
	_, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/notify/tasks", nil)
	if c := out["tasks"].(map[string]any)["industry_flow"].(map[string]any); c["end"] != false || c["flow_measure"] != "inst" || c["flow_days"] != 3. {
		t.Fatal(c)
	}
	if got := look("2026-12-24 21:00"); len(got) != 0 {
		t.Fatal(got)
	}

	choose(200, nil)
	body(look("2026-12-24 21:00"), "產業連續流入：半導體業", "12/24 收盤後，法人剛達到連續 3 天買超：",
		"半導體業：3 天合計 +3.03 億元，最後一天 +1.01 億元，產業漲跌 +1.00%", "已經連續更久：鋼鐵工業 6 天", estimate)
	if got := look("2026-12-24 21:01"); len(got) != 0 {
		t.Fatal("told twice", got)
	}
	// Another number of days, another industry; none at all, nothing told and
	// nothing claimed.
	again()
	choose(200, map[string]any{"flow_days": 6})
	body(look("2026-12-24 21:00"), "產業連續流入：鋼鐵工業", "12/24 收盤後，法人剛達到連續 6 天買超：", "鋼鐵工業：6 天合計 +6.06 億元，最後一天 +1.01 億元，產業漲跌 +1.00%", estimate)
	again()
	choose(200, map[string]any{"flow_days": 4})
	if got := look("2026-12-24 21:00"); len(got) != 0 || f.count(t, `SELECT count(*) FROM industry_flow_notices`) != 0 {
		t.Fatal(got)
	}

	// The brokers are not in: nothing until they are.
	choose(200, map[string]any{"flow_measure": "broker", "flow_days": 14})
	if got := look("2026-12-24 21:00"); len(got) != 0 {
		t.Fatal(got)
	}
	f.sql(t, `INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) SELECT symbol,date,CASE WHEN symbol='9003' THEN 3000000 WHEN symbol='9001' THEN 1500000 ELSE 0 END,1000000,15,'test',2 FROM prices WHERE date='2026-12-24'`)
	if got := look("2026-12-24 21:20"); len(got) != 0 {
		t.Fatal("before they were added up", got)
	}
	sync()
	if got := look("2026-12-24 21:40"); len(got) != 0 {
		t.Fatal("it has gone on for longer", got)
	}
	f.sql(t, `UPDATE broker_daily SET top_buy=0,revision=3 WHERE symbol='9003' AND date='2026-12-10'`)
	sync()
	sync()
	body(look("2026-12-24 21:41"), "產業連續流入：航運業", "12/24 收盤後，主力剛達到連續 14 天買超：", "航運業：14 天合計 +28.3 億元，最後一天 +2.02 億元，產業漲跌 +1.00%", estimate)

	// The member's own stocks' industries alone.
	again()
	choose(200, map[string]any{"watch_only": true})
	if got := look("2026-12-24 21:00"); len(got) != 0 {
		t.Fatal(got)
	}
	f.sql(t, `INSERT INTO watchlists(user_id,symbol) VALUES($1,'9001')`, f.uid)
	body(look("2026-12-24 21:00"), "產業連續流入：半導體業", "12/24 收盤後，法人剛達到連續 3 天買超：",
		"半導體業：3 天合計 +3.03 億元，最後一天 +1.01 億元，產業漲跌 +1.00%（自選：9001 甲）", estimate)

	// Late is late: once the next day has opened it is no news.
	again()
	if got := look("2026-12-25 09:00"); len(got) != 0 {
		t.Fatal(got)
	}
	if got := look("2026-12-25 08:59"); len(got) != 1 {
		t.Fatal(got)
	}
	again()
	choose(200, map[string]any{"end": false})
	if got := look("2026-12-24 21:00"); len(got) != 0 {
		t.Fatal(got)
	}
	for _, bad := range []map[string]any{{"flow_days": 1}, {"flow_days": 21}, {"flow_measure": "price"}} {
		choose(400, bad)
	}
	// A page from before the two were there.
	status, saved := otpHTTP(t, f.client, f.srv.URL, "PUT", "/notify/tasks/industry_flow", map[string]any{"end": true, "channels": []string{"browser"}, "min_seconds": 0})
	if status != 200 || saved["flow_measure"] != "inst" || saved["flow_days"] != 3. {
		t.Fatal(status, saved)
	}
}

// The share of what is traded, in points and without a sum.
func TestIndustryStreakText(t *testing.T) {
	move := -1.234
	runs := []notify.FlowRun{}
	for i := range 12 {
		runs = append(runs, notify.FlowRun{Industry: fmt.Sprint("產業", i), Days: 3, Sum: 12.34, Today: .5, Move: &move})
	}
	title, body := notify.FlowText("2026-12-24", "share", 3, runs, runs[:7])
	lines := strings.Split(body, "\n")
	if title != "產業連續流入：產業0、產業1、產業2等 12 個產業" || lines[0] != "12/24 收盤後，成交占比剛達到連續 3 天高於前 20 天平均：" ||
		lines[1] != "產業0：最後一天 +0.50 個百分點，產業漲跌 −1.23%" || lines[11] != "另有 2 個產業，請到網站的「資金流向」查看。" ||
		lines[12] != "已經連續更久：產業0 3 天、產業1 3 天、產業2 3 天、產業3 3 天、產業4 3 天、產業5 3 天等 7 個產業" || len(lines) != 13 {
		t.Fatalf("%q\n%q", title, lines)
	}
}

// 資金流向's Excel: the frame shown, the stocks of the industry open and every
// frame of the range by each measure.
func TestIndustryFlowExport(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	flowMarket(t, f)
	f.sql(t, `INSERT INTO watchlists(user_id,symbol) VALUES($1,'9002')`, f.uid)
	get := func(query string, want int) *excelize.File {
		t.Helper()
		req, _ := http.NewRequest("GET", f.srv.URL+"/api/v1/industry-flow/export"+query, nil)
		res, err := f.client.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		raw, _ := io.ReadAll(res.Body)
		if res.StatusCode != want {
			t.Fatal(query, res.StatusCode, string(raw))
		}
		if want != 200 {
			return nil
		}
		if name, _ := url.PathUnescape(res.Header.Get("Content-Disposition")); !strings.Contains(name, "暮盤_資金流向_") || !strings.Contains(name, "industry-flow-") {
			t.Fatal(res.Header)
		}
		book, err := excelize.OpenReader(bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		return book
	}
	sheet := func(book *excelize.File, name string) [][]string {
		t.Helper()
		rows, err := book.GetRows(name, excelize.Options{RawCellValue: true})
		if err != nil {
			t.Fatal(name, err, book.GetSheetList())
		}
		return rows
	}
	cellOf := func(rows [][]string, row int, title string) string {
		t.Helper()
		i := slices.Index(rows[0], title)
		if i < 0 {
			t.Fatal("no column", title, rows[0])
		}
		if i >= len(rows[row]) {
			return ""
		}
		return rows[row][i]
	}
	book := get("?unit=day&range=20&measure=inst&date=2026-12-24&industry="+"%E9%8B%BC%E9%90%B5%E5%B7%A5%E6%A5%AD", 200)
	if got := strings.Join(book.GetSheetList(), " "); got != "產業排行 鋼鐵工業的股票 法人買賣超 成交占比變化 外資買賣超 投信買賣超 主力買賣超" {
		t.Fatal(got)
	}
	rank := sheet(book, "產業排行")
	if len(rank) != 4 || cellOf(rank, 3, "產業") != "航運業" || cellOf(rank, 3, "法人買賣超（億元）") != "-1.01" || cellOf(rank, 1, "法人買賣超（億元）") != "1.01" || cellOf(rank, 1, "名次") != "1" ||
		cellOf(rank, 1, "主力買賣超（億元）") != "" || cellOf(rank, 1, "備註") != "最後一天的法人或主力還沒公布" || cellOf(rank, 1, "漲跌幅") != "0.01" {
		t.Fatal(rank)
	}
	streaks := map[string]string{}
	for i := 1; i < 4; i++ {
		streaks[cellOf(rank, i, "產業")] = cellOf(rank, i, "法人買賣超連續（天，負數是流出）")
	}
	if streaks["半導體業"] != "3" || streaks["鋼鐵工業"] != "6" || !strings.HasPrefix(streaks["航運業"], "-") {
		t.Fatal(streaks)
	}
	stocks := sheet(book, "鋼鐵工業的股票")
	if len(stocks) != 2 || cellOf(stocks, 1, "代號") != "9002" || cellOf(stocks, 1, "市場") != "上櫃" || cellOf(stocks, 1, "自選") != "自選" || cellOf(stocks, 1, "外資買賣超（億元）") != "1.01" {
		t.Fatal(stocks)
	}
	history := sheet(book, "法人買賣超")
	// Ten days have to come before the first: twenty of the thirty are left.
	if len(history) != 4 || len(history[0]) != 21 || history[0][20] != "2026/12/24" || history[0][0] != "產業（億元）" || cellOf(history, 3, "2026/12/24") != "-1.01" {
		t.Fatal(history[0], len(history))
	}
	// Five days together, an earlier one, and months.
	week := sheet(get("?unit=week&range=60&measure=share&date=2026-12-23", 200), "產業排行")
	if cellOf(week, 1, "起日") != "2026-12-19" || cellOf(week, 1, "迄日") != "2026-12-23" || cellOf(week, 1, "備註") != "" {
		t.Fatal(week)
	}
	get("?unit=month&range=12", 404) // two months are too few to compare
	for query, want := range map[string]int{"?unit=year": 400, "": 400, "?unit=day&measure=price": 400, "?unit=day&date=2020-01-01": 404, "?unit=day&industry=x": 404} {
		get(query, want)
	}
}

// A scan of Pine 選股器 is deleted as an earlier screening is, by its own
// address alone.
func TestDeletePineScreening(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO users(username,password_hash,role,status,email) VALUES('another','x','member','active','another@example.test')`)
	add := func(owner int64, definition, state string) (run int64) {
		t.Helper()
		if err := f.app.S.DB.QueryRow(context.Background(), `WITH j AS (INSERT INTO jobs(kind,state,params,created_by) VALUES('screening',$3,'{"run_id":1}',$1) RETURNING id)
			INSERT INTO screening_runs(user_id,job_id,date,requested_date,definition,engine_version,revision) SELECT $1,id,'2026-12-24','2026-12-24',$2::jsonb,'pine:test',1 FROM j RETURNING id`, owner, definition, state).Scan(&run); err != nil {
			t.Fatal(err)
		}
		f.sql(t, `INSERT INTO screening_run_days(run_id,date,universe) VALUES($1,'2026-12-24','["9001","9002"]')`, run)
		f.sql(t, `INSERT INTO screening_results(run_id,symbol,date,status,payload) SELECT $1,s,'2026-12-24','matched','{}' FROM unnest(array['9001','9002']) s`, run)
		return run
	}
	const pine = `{"pine":{"name":"示範指標","timeframe":"1D","source":"private"}}`
	remove := func(path string, want int) {
		t.Helper()
		if status, out := otpHTTP(t, f.client, f.srv.URL, "DELETE", path, nil); status != want {
			t.Fatal(path, status, out)
		}
	}
	rows := func(run int64) int {
		return f.count(t, `SELECT (SELECT count(*) FROM screening_runs WHERE id=$1)+(SELECT count(*) FROM screening_run_days WHERE run_id=$1)+(SELECT count(*) FROM screening_results WHERE run_id=$1)`, run)
	}
	done, running, plain, theirs := add(f.uid, pine, "completed"), add(f.uid, pine, "running"), add(f.uid, `{}`, "completed"), add(f.uid+1, pine, "completed")
	remove(fmt.Sprint("/pine-screening-runs/", running), 409)
	remove(fmt.Sprint("/pine-screening-runs/", plain), 404)
	remove(fmt.Sprint("/pine-screening-runs/", theirs), 404)
	remove(fmt.Sprint("/screening-runs/", done), 404)
	remove(fmt.Sprint("/pine-screening-runs/", done), 200)
	remove(fmt.Sprint("/pine-screening-runs/", done), 404)
	if rows(done) != 0 || rows(running) != 4 || rows(plain) != 4 || rows(theirs) != 4 {
		t.Fatal(rows(done), rows(running), rows(plain), rows(theirs))
	}
	for range 22 {
		add(f.uid, pine, "completed")
	}
	for query, want := range map[string]int{"": 20, "?all=1": 23} {
		_, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-screening-runs"+query, nil)
		items := out["items"].([]any)
		if len(items) != want || strings.Contains(fmt.Sprint(items), "private") {
			t.Fatal(query, len(items))
		}
	}
}
