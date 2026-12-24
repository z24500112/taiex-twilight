package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"testing"
	"time"

	"twstock/internal/notify"
	"twstock/internal/research"
)

// 個股提醒: a stock followed as a backtest follows it, told about once for
// a version of its rule, of the member who has the module on.
func TestPositionReminders(t *testing.T) {
	cond := func(op, field string, v float64) research.Condition {
		return research.Condition{Op: op, Left: research.Operand{Field: field}, Right: research.Operand{Value: v}}
	}
	d := research.DefaultDefinition()
	d.Type, d.HoldDays, d.MaxPositions, d.Allocation, d.Slippage = "swing", 1000, 2, .4, 0
	d.Entry, d.Exit = cond("gt", "close", 0), cond("lt", "close", 0)
	// The backtest buys both stocks early and holds them to its end.
	_, run, f := matchWholeSeries(t, d)
	ctx := context.Background()
	request := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		code, data := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code != want {
			t.Fatalf("%s %s: %d %v", method, path, code, data)
		}
		return data
	}
	var raw []byte
	positions := map[string]research.Position{}
	f.app.S.DB.QueryRow(ctx, `SELECT result->'positions' FROM backtests WHERE id=$1`, run).Scan(&raw)
	json.Unmarshal(raw, &positions)
	held, ok := positions["2330"]
	if !ok || held.Days < 50 {
		t.Fatal(positions)
	}

	// Followed from its entry by hand, it stands as the backtest left it.
	own := research.OwnPosition(held.EntryKey, held.EntryPrice)
	days, err := research.FollowPosition(ctx, f.app.S, "2330", own, "", "2026-10-30", research.ReminderRule{Days: 1})
	if err != nil || len(days) == 0 {
		t.Fatal(err, days)
	}
	last := days[len(days)-1]
	if last.Days != held.Days || last.Close != held.LastPrice || math.Abs(last.Return-(held.LastPrice/held.EntryPrice-1)) > 1e-12 || math.Abs(last.Drawdown-(held.PeakClose-held.LastPrice)/held.PeakClose) > 1e-12 {
		t.Fatalf("%+v\n%+v", last, held)
	}
	if days[0].Date != held.EntryKey || days[0].Days != 1 {
		t.Fatalf("%+v", days[0])
	}
	// And one taken over from a backtest half way goes on to the same end.
	half := len(days) / 2
	mid := own
	mid.Days, mid.LastPrice = days[half].Days, days[half].Close
	for _, x := range days[:half+1] {
		mid.PeakClose = math.Max(mid.PeakClose, x.Close)
	}
	rest, err := research.FollowPosition(ctx, f.app.S, "2330", mid, days[half].Date, "2026-10-30", research.ReminderRule{Days: 1})
	if err != nil || len(rest) != len(days)-half-1 || fmt.Sprintf("%+v", rest[len(rest)-1]) != fmt.Sprintf("%+v", last) {
		t.Fatalf("%v %d %+v\n%+v", err, len(rest), rest[len(rest)-1], last)
	}

	// The page. The rules that make no sense are refused.
	add := func(body map[string]any, want int) int64 {
		t.Helper()
		id, _ := request("POST", "/position-reminders", body, want)["id"].(float64)
		return int64(id)
	}
	rule := func(days int, op string, c *research.Condition) research.ReminderRule {
		return research.ReminderRule{Days: days, Op: op, Condition: c}
	}
	up, never := cond("gte", "position_return", -1), cond("lt", "position_return", -1)
	mine := func(r research.ReminderRule) map[string]any {
		return map[string]any{"symbol": "2330", "entry_date": "2026-10-26", "entry_price": 100, "rule": r, "note": "看量"}
	}
	add(mine(rule(0, "", nil)), 400)
	add(mine(rule(5, "", &up)), 400)
	intraday := research.Condition{Op: "gt", Left: research.Operand{Field: "intraday_price", At: "10:00"}, Right: research.Operand{Value: 1.}}
	add(mine(rule(0, "", &intraday)), 400)
	bad := mine(rule(3, "", nil))
	bad["symbol"] = "0000"
	add(bad, 400)
	bad = mine(rule(3, "", nil))
	bad["entry_date"] = "2099-01-01"
	add(bad, 400)
	// 2026-10-26 is a Monday; 10-30, the last day of prices, its fifth day.
	fifth, sixth := add(mine(rule(5, "", nil)), 200), add(mine(rule(6, "or", &never)), 200)
	both := add(mine(rule(6, "and", &up)), 200)
	taken := add(map[string]any{"run_id": run, "symbol": "1101", "rule": rule(0, "", &up)}, 200)
	add(map[string]any{"run_id": run, "symbol": "6806", "rule": rule(3, "", nil)}, 404)
	list := request("GET", "/position-reminders", nil, 200)
	items := list["items"].([]any)
	if len(items) != 4 || items[0].(map[string]any)["from_backtest"] != true || items[0].(map[string]any)["last"] != nil {
		// The backtest ends on the last day: nothing after it yet.
		t.Fatal(items)
	}
	if last := items[3].(map[string]any)["last"].(map[string]any); last["days"] != 5. || last["date"] != "2026-10-30" {
		t.Fatal(last)
	}

	told := []notify.Delivery{}
	look := func(at string) []notify.Delivery {
		t.Helper()
		now, err := time.Parse("2006-01-02 15:04 -0700", at+" +0800")
		if err != nil {
			t.Fatal(err)
		}
		told = nil
		w := &notify.Worker{S: f.app.S}
		if err := w.Reminders(ctx, now, func(ctx context.Context, d notify.Delivery) (notify.Delivery, error) {
			d, err := notify.Deliver(ctx, f.app.S, nil, nil, d)
			told = append(told, d)
			return d, err
		}); err != nil {
			t.Fatal(err)
		}
		return told
	}
	if got := look("2026-10-30 22:00"); len(got) != 0 {
		t.Fatal("told with the module off", got)
	}
	request("PUT", "/preferences/modules", map[string]any{"modules": map[string]bool{"reminders": true}}, 200)
	got := look("2026-10-30 22:00")
	if len(got) != 1 || got[0].Title != "個股提醒：2330 波動乙" || !strings.HasPrefix(got[0].Body, "2330 波動乙：已到第 5 天，10/30 收盤 ") || !strings.HasSuffix(got[0].Body, "（看量）") || got[0].Task.Kind != notify.KindReminder {
		t.Fatalf("%+v", got)
	}
	if got = look("2026-10-30 22:30"); len(got) != 0 {
		t.Fatal("told twice", got)
	}

	// Monday: a day more. Its prices not in, nothing is judged.
	f.sql(t, `INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-10-31'::date,'2026-11-03','1 day')d`)
	if got = look("2026-11-02 18:00"); len(got) != 0 {
		t.Fatal("before the day's prices", got)
	}
	f.sql(t, `INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision) SELECT symbol,'2026-11-02',101,102,100,101,10000000,1010000000,'twse','test',1 FROM instruments WHERE delisted_on IS NULL;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockPriceLimit',symbol,'2026-11-02','test','{"limit_up":1000,"limit_down":1}',1 FROM instruments;
		UPDATE coverage SET end_date='2026-11-02'`)
	got = look("2026-11-02 22:00")
	if len(got) != 1 || got[0].Title != "個股提醒：3 檔股票需要查看" || strings.Count(got[0].Body, "\n") != 2 || !strings.Contains(got[0].Body, "已到第 6 天且提醒條件成立") || !strings.Contains(got[0].Body, "1101 波動甲：提醒條件成立") {
		t.Fatalf("%+v", got)
	}
	_ = both
	list = request("GET", "/position-reminders", nil, 200)
	if list["unseen"] != 4. || len(list["hits"].([]any)) != 4 {
		t.Fatal(list["unseen"], list["hits"])
	}
	for _, x := range list["items"].([]any) {
		item := x.(map[string]any)
		if int64(item["id"].(float64)) == taken && item["last"].(map[string]any)["days"] != float64(positions["1101"].Days+1) {
			t.Fatal("the backtest's position goes on from its days", item["last"], positions["1101"].Days)
		}
	}

	// A changed rule is watched afresh; a changed note is not.
	path := fmt.Sprintf("/position-reminders/%d", fifth)
	request("PUT", path, map[string]any{"rule": rule(5, "", nil), "note": "改備註"}, 200)
	if got = look("2026-11-02 22:30"); len(got) != 0 {
		t.Fatal(got)
	}
	request("PUT", path, map[string]any{"rule": rule(4, "", nil), "note": "改天數"}, 200)
	if got = look("2026-11-02 23:00"); len(got) != 1 || !strings.Contains(got[0].Body, "已到第 4 天") {
		t.Fatal(got)
	}
	request("POST", "/position-reminders/seen", map[string]any{"all": true}, 200)
	if list = request("GET", "/position-reminders", nil, 200); list["unseen"] != 0. {
		t.Fatal(list["unseen"])
	}

	// Not told when the member does not want it; still in the list.
	request("PUT", "/notify/tasks/reminder", map[string]any{"start": false, "end": false, "channels": []string{"browser"}, "min_seconds": 0}, 200)
	request("PUT", path, map[string]any{"rule": rule(3, "", nil)}, 200)
	if got = look("2026-11-02 23:30"); len(got) != 0 {
		t.Fatal(got)
	}
	if list = request("GET", "/position-reminders", nil, 200); list["unseen"] != 1. {
		t.Fatal(list["unseen"])
	}

	// Another member's are out of reach.
	f.sql(t, `INSERT INTO users(username,password_hash,display_name,status,role) VALUES('another','unused','another','active','member');
		UPDATE position_reminders SET user_id=(SELECT id FROM users WHERE username='another')`)
	request("PUT", path, map[string]any{"rule": rule(3, "", nil)}, 404)
	request("DELETE", fmt.Sprintf("/position-reminders/%d", sixth), nil, 404)
	if list = request("GET", "/position-reminders", nil, 200); list["unseen"] != 0. || list["items"] != nil && len(list["items"].([]any)) != 0 {
		t.Fatal(list)
	}
}
