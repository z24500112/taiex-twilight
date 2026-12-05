package httpapi

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/xuri/excelize/v2"

	"twstock/internal/store"
)

// The market list sorts every matching stock, not only one page, and exports
// all of them with the columns the page shows.
func TestMarketListSortsAndExportsEveryMatchingStock(t *testing.T) {
	database := os.Getenv("TEST_DATABASE_URL")
	if database == "" {
		t.Skip("set TEST_DATABASE_URL for isolated PostgreSQL integration test")
	}
	ctx := context.Background()
	admin, err := pgxpool.New(ctx, database)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	schema := fmt.Sprintf("twstock_test_%d", time.Now().UnixNano())
	quoted := pgx.Identifier{schema}.Sanitize()
	if _, err = admin.Exec(ctx, "CREATE SCHEMA "+quoted); err != nil {
		t.Fatal(err)
	}
	defer admin.Exec(ctx, "DROP SCHEMA "+quoted+" CASCADE")
	u, _ := url.Parse(database)
	q := u.Query()
	q.Set("search_path", schema)
	u.RawQuery = q.Encode()
	st, err := store.Open(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	defer st.DB.Close()
	s := &Server{S: st}
	var uid int64
	if err = st.DB.QueryRow(ctx, `INSERT INTO users(username,display_name,password_hash,status) VALUES('market','市場',' ','active') RETURNING id`).Scan(&uid); err != nil {
		t.Fatal(err)
	}
	// Four stocks: closes 30, 10, 40 and none; trust ratios 0.02, none, -0.01, 0.05.
	for _, sql := range []string{
		`INSERT INTO instruments(symbol,name,market) VALUES('1101','台泥','twse'),('2330','台積電','twse'),('2317','鴻海','twse'),('6488','環球晶','tpex')`,
		`INSERT INTO prices(symbol,date,close,change,volume,market,source,revision) VALUES
			('1101','2026-12-04',30,1,1000,'twse','test',1),('2330','2026-12-04',10,-2,1000,'twse','test',1),('2317','2026-12-04',40,0.5,1000,'twse','test',1)`,
		`INSERT INTO signals(symbol,date,profile,rule_id,revision,list_signal,direction,status,missing,metrics,evidence) VALUES
			('1101','2026-12-04','finmind',1,1,'launch','bullish','complete','[]','{"e":0.02,"g":0.001}','{}'),
			('2330','2026-12-04','finmind',1,1,'none','neutral','complete','[]','{"g":-0.004}','{}'),
			('2317','2026-12-04','finmind',1,1,'hold','bearish','complete','[]','{"e":-0.01,"g":0.003}','{}'),
			('6488','2026-12-04','finmind',1,1,'improve','neutral','complete','[]','{"e":0.05}','{}')`,
	} {
		if _, err = st.DB.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	get := func(path string, handler func(w http.ResponseWriter, r *http.Request)) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", path, nil)
		r = r.WithContext(context.WithValue(r.Context(), identityKey, identity{ID: uid, Role: "member", Status: "active"}))
		w := httptest.NewRecorder()
		handler(w, r)
		return w
	}
	list := func(query string) []string {
		w := get("/api/v1/instruments?date=2026-12-04&rule_id=1&listing=&"+query, s.instruments)
		if w.Code != 200 {
			t.Fatalf("%s: %d %s", query, w.Code, w.Body)
		}
		var body struct {
			Items []map[string]any `json:"items"`
			Total float64          `json:"total"`
		}
		json.Unmarshal(w.Body.Bytes(), &body)
		if body.Total != 4 {
			t.Fatalf("%s: total %v", query, body.Total)
		}
		symbols := []string{}
		for _, item := range body.Items {
			symbols = append(symbols, item["symbol"].(string))
		}
		return symbols
	}
	for query, want := range map[string]string{
		"sort=close&sort_dir=desc":                     "2317,1101,2330,6488",
		"sort=close&sort_dir=asc":                      "2330,1101,2317,6488",
		"sort=trust5":                                  "6488,1101,2317,2330",
		"sort=main5&sort_dir=asc":                      "2330,1101,2317,6488",
		"sort=change&sort_dir=desc&page_size=2":        "1101,2317",
		"sort=change&sort_dir=desc&page_size=2&page=2": "2330,6488",
		// Without market data every value is missing: symbol order.
		"sort=holder400&page_size=3": "1101,2317,2330",
	} {
		if got := strings.Join(list(query), ","); got != want {
			t.Fatalf("%s: %s, want %s", query, got, want)
		}
	}
	export := func(format string) []byte {
		w := get("/api/v1/instruments/export?date=2026-12-04&rule_id=1&listing=&sort=close&sort_dir=desc&page=2&page_size=1&format="+format,
			s.marketListExport)
		if w.Code != 200 {
			t.Fatalf("%s: %d %s", format, w.Code, w.Body)
		}
		if !strings.Contains(w.Header().Get("Content-Disposition"), `filename="market-2026-12-04.`+format+`"`) {
			t.Fatalf("%s: %s", format, w.Header().Get("Content-Disposition"))
		}
		return w.Body.Bytes()
	}
	// Every row, in the list's order, whatever page the list shows.
	records, err := csv.NewReader(bytes.NewReader(bytes.TrimPrefix(export("csv"), []byte{0xEF, 0xBB, 0xBF}))).ReadAll()
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 5 || records[0][0] != "股票代號" || records[1][0] != "2317" || records[3][0] != "2330" || records[4][0] != "6488" {
		t.Fatalf("csv %v", records)
	}
	header := strings.Join(records[0], "|")
	for _, label := range []string{"收盤價（元）", "投信 5 日／股本（%）", "外資 5 日買超／股本（%）", "400 張大戶週增減（百分點）", "1000 張大戶週增減（百分點）", "籌碼訊號", "%短線方向"} {
		if !strings.Contains(header, label) {
			t.Fatalf("csv header %s lacks %s", header, label)
		}
	}
	var table struct {
		Columns []struct{ Key, Label string } `json:"columns"`
		Items   []map[string]any              `json:"items"`
	}
	if err = json.Unmarshal(export("json"), &table); err != nil || len(table.Items) != 4 || table.Items[1]["symbol"] != "1101" ||
		table.Items[1]["trust5"] != 2.0 || table.Items[1]["signal"] != "閃電發動點" {
		t.Fatalf("json %v %v", err, table.Items)
	}
	book, err := excelize.OpenReader(bytes.NewReader(export("xlsx")))
	if err != nil {
		t.Fatal(err)
	}
	rows, err := book.GetRows(book.GetSheetName(0))
	if err != nil || len(rows) != 5 || rows[1][0] != "2317" {
		t.Fatalf("xlsx %v %v", err, rows)
	}
	if w := get("/api/v1/instruments/export?date=2026-12-04&rule_id=1&format=pdf", s.marketListExport); w.Code != 400 {
		t.Fatalf("pdf export %d", w.Code)
	}
}
