package httpapi

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/xuri/excelize/v2"
	"twstock/internal/research"
	"twstock/internal/screenexport"
)

func TestScreeningExportOperandLabels(t *testing.T) {
	d := research.DefaultScreen()
	short := research.Operand{Field: "sma", Period: 5}
	long := research.Operand{Field: "sma", Period: 20, Lag: 1, Window: 3, Aggregate: "mean"}
	d.Condition = research.Condition{Op: "gt", Left: short, Right: long}
	d.Sort = short
	cols := screenexport.Columns(d)
	if len(cols) != 13 || !strings.Contains(cols[10].Label, "5 期") || !strings.Contains(cols[11].Label, "最近 3 根平均 前 1 期") || !strings.Contains(cols[11].Label, "20 期）"+"（元）") {
		t.Fatal(cols)
	}
}

func TestScreeningRefinementAndDownloads(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on)
		SELECT (9700+n)::text,'測試'||n,'twse','stock','2020-01-01' FROM generate_series(1,60)n;
		INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES
		('0050','測試,ETF','twse','etf','2020-01-01'),('9800','缺行情','twse','stock','2020-01-01');
		INSERT INTO prices(symbol,date,market,source,revision,open,high,low,close,change,volume,amount)
		SELECT symbol,'2026-10-20','twse','test',1,p,p,p,p,1,1100,1100*p FROM
		(SELECT symbol,CASE WHEN symbol='0050' THEN 101 ELSE symbol::int-9700 END p FROM instruments WHERE symbol='0050' OR symbol BETWEEN '9701' AND '9760')q;`)
	request := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code != want {
			t.Fatalf("%s %s: %d %v", method, path, code, out)
		}
		return out
	}
	d := research.DefaultScreen()
	d.IncludeETF = true
	d.Condition = research.Condition{Op: "gte", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 8.0}}
	d.Sort = research.Operand{Field: "change_rate"}
	start := func(parent any, date string, total int) map[string]any {
		t.Helper()
		run := request("POST", "/screening-runs", map[string]any{"parent_run_id": parent, "definition": d, "date": date}, 202)
		if run["total"] != float64(total) || run["date"] != "2026-10-20" {
			t.Fatal(run)
		}
		return run
	}
	finish := func(run map[string]any) {
		t.Helper()
		jid, rid := int64(run["job_id"].(float64)), int64(run["id"].(float64))
		f.sql(t, "UPDATE jobs SET state='running' WHERE id=$1", jid)
		if err := (research.ScreenWorker{S: f.app.S}).Step(context.Background(), jid, rid); err != nil {
			t.Fatal(err)
		}
	}
	path := func(run map[string]any) string { return fmt.Sprintf("/screening-runs/%.0f", run["id"]) }
	parent := start(nil, "2026-10-21", 62)
	request("POST", "/screening-runs", map[string]any{"parent_run_id": parent["id"], "definition": d}, 409)
	request("GET", path(parent)+"/export?format=json", nil, 409)
	finish(parent)
	// Previous releases saved some rows with field values but without operand details.
	f.sql(t, `UPDATE screening_results SET payload=payload-'operands' WHERE run_id=$1 AND symbol='0050'`, int64(parent["id"].(float64)))
	request("POST", "/screening-runs", map[string]any{"parent_run_id": parent["id"], "definition": d, "date": "2026-10-21"}, 400)
	request("GET", path(parent)+"/export?format=pdf", nil, 400)
	request("GET", path(parent)+"/export?format=csv&status=invalid", nil, 400)
	// Later corrections affect the child's calculations but never the parent's candidates or downloads.
	f.sql(t, `UPDATE prices SET open=500, high=500, low=500, close=500 WHERE symbol IN ('9701','9709')`)
	checkExports := func(run map[string]any, status string, count int) {
		t.Helper()
		query := "status=" + status + "&sort=close&direction=desc"
		var list []map[string]any
		for page := 1; ; page++ {
			out := request("GET", path(run)+"/results?"+query+fmt.Sprintf("&page_size=25&page=%d", page), nil, 200)
			for _, entry := range out["items"].([]any) {
				list = append(list, entry.(map[string]any))
			}
			if page == int(out["total_pages"].(float64)) {
				break
			}
		}
		if len(list) != count {
			t.Fatalf("%s list %d, want %d", status, len(list), count)
		}
		for _, format := range []string{"json", "csv", "xlsx"} {
			resp, err := f.client.client.Get(f.srv.URL + "/api/v1" + path(run) + "/export?" + query + "&page_size=25&page=2&format=" + format)
			if err != nil {
				t.Fatal(err)
			}
			data, err := io.ReadAll(resp.Body)
			resp.Body.Close()
			category := status
			if category == "" {
				category = "all"
			}
			filename := fmt.Sprintf("screening-2026-10-20-%.0f-%s.%s", run["id"], category, format)
			if err != nil || resp.StatusCode != 200 || !strings.Contains(resp.Header.Get("Content-Disposition"), filename) {
				t.Fatalf("download %s %s %v", filename, resp.Status, err)
			}
			if format == "json" {
				var table screenexport.Table
				if err = json.Unmarshal(data, &table); err != nil || len(table.Items) != count || len(table.Columns) != 13 {
					t.Fatalf("json %v %d %d", err, len(table.Items), len(table.Columns))
				}
				for i, v := range table.Items {
					want := list[i]
					for _, k := range []string{"symbol", "name", "date", "market", "status", "close", "change_rate", "volume_lots", "amount", "paid_capital", "missing"} {
						if !reflect.DeepEqual(v[k], want[k]) {
							t.Fatalf("json row %d %s = %v; want %v", i, k, v[k], want[k])
						}
					}
					if v["condition_1"] != want["close"] || v["condition_2"] != want["change_rate"] {
						t.Fatal(v)
					}
				}
				continue
			}
			var records [][]string
			if format == "csv" {
				if !bytes.HasPrefix(data, []byte("\uFEFF")) {
					t.Fatal("missing CSV BOM")
				}
				records, err = csv.NewReader(bytes.NewReader(data[3:])).ReadAll()
			} else {
				book, e := excelize.OpenReader(bytes.NewReader(data))
				if e != nil {
					t.Fatal(e)
				}
				records, err = book.GetRows("選股結果", excelize.Options{RawCellValue: true})
				if count > 0 && list[0]["symbol"] == "0050" {
					kind, _ := book.GetCellType("選股結果", "A2")
					percent, _ := book.GetCellValue("選股結果", "G2")
					if kind != excelize.CellTypeInlineString || percent != "1.00%" {
						t.Fatalf("Excel symbol type %v, percentage %q", kind, percent)
					}
				}
				book.Close()
			}
			if err != nil || len(records) != count+1 || records[0][0] != "股票代號" || records[0][12] != "缺漏原因" {
				t.Fatalf("%s rows %d, err %v", format, len(records), err)
			}
			for i, row := range records[1:] {
				want := list[i]
				if len(row) < 5 || row[0] != want["symbol"] || row[1] != want["name"] || row[3] != want["date"] {
					t.Fatalf("%s row %v", format, row)
				}
				for _, col := range []int{5, 6, 10, 11} {
					k := "close"
					if col == 6 || col == 11 {
						k = "change_rate"
					}
					value := ""
					if len(row) > col {
						value = row[col]
					}
					if want[k] == nil {
						if value != "" {
							t.Fatalf("%s %s want empty: %s", format, k, value)
						}
						continue
					}
					v, e := strconv.ParseFloat(strings.TrimSuffix(value, "%"), 64)
					expected := want[k].(float64)
					if format == "csv" && k == "change_rate" {
						if !strings.HasSuffix(value, "%") {
							t.Fatal(value)
						}
						expected *= 100
					}
					if e != nil || math.Abs(v-expected) > 1e-10 {
						t.Fatalf("%s %s got %s want %v", format, k, value, expected)
					}
				}
				if want["status"] == "unknown" && (len(row) < 13 || row[12] == "") {
					t.Fatalf("%s lost missing reasons", format)
				}
			}
		}
	}
	for _, v := range []struct {
		s string
		n int
	}{{"matched", 54}, {"unmatched", 7}, {"unknown", 1}, {"", 62}} {
		checkExports(parent, v.s, v.n)
	}
	if got := request("GET", path(parent)+"/export?format=json", nil, 200); len(got["items"].([]any)) != 54 {
		t.Fatal("default export category")
	}
	d.Condition.Right.Value = 60.0
	child := start(parent["id"], "", 54)
	finish(child)
	if got := request("GET", path(child), nil, 200); got["parent_run_id"] != parent["id"] {
		t.Fatal(got)
	}
	d.Condition.Right.Value = 0.0
	grandchild := start(child["id"], "", 3)
	finish(grandchild)
	out := request("GET", path(grandchild)+"/results?sort=symbol&direction=asc&status=matched", nil, 200)
	var symbols []string
	for _, item := range out["items"].([]any) {
		symbols = append(symbols, item.(map[string]any)["symbol"].(string))
	}
	if !reflect.DeepEqual(symbols, []string{"0050", "9709", "9760"}) {
		t.Fatal(symbols)
	}
	checkExports(grandchild, "unknown", 0)
	d.Symbols = []string{"0050", "9701", "9800"}
	d.IncludeETF = false
	empty := start(parent["id"], "", 0)
	finish(empty)
	request("POST", "/screening-runs", map[string]any{"parent_run_id": empty["id"], "definition": d}, 409)
	f.sql(t, `INSERT INTO users(username,password_hash,status) VALUES('screen-private','test-only','active')`)
	f.sql(t, `UPDATE screening_runs SET user_id=(SELECT id FROM users WHERE username='screen-private') WHERE id=$1`, int64(parent["id"].(float64)))
	// The administrator reads and downloads another member's run, and does not
	// refine it; a member does neither.
	request("GET", path(parent), nil, 200)
	if resp, err := f.client.client.Get(f.srv.URL + "/api/v1" + path(parent) + "/export?format=xlsx"); err != nil || resp.StatusCode != 200 {
		t.Fatal("administrator download", err, resp)
	} else {
		resp.Body.Close()
	}
	request("POST", "/screening-runs", map[string]any{"parent_run_id": parent["id"], "definition": d}, 404)
	f.sql(t, `UPDATE users SET role='member' WHERE username='recovery_admin'`)
	request("GET", path(parent), nil, 404)
	request("GET", path(parent)+"/export?format=xlsx", nil, 404)
	f.sql(t, `UPDATE users SET role='admin' WHERE username='recovery_admin'`)
}
