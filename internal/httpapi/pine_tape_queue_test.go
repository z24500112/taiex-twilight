package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"twstock/internal/store"
)

// A footprint's date query downloads the tape of trading days without one,
// once per stock, and never asks FinMind again for a day it already answered.
func TestPineTapeQueuesMissingTradingDays(t *testing.T) {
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
	if err = st.DB.QueryRow(ctx, `INSERT INTO users(username,display_name,password_hash,status) VALUES('tape','逐筆',' ','active') RETURNING id`).Scan(&uid); err != nil {
		t.Fatal(err)
	}
	for _, sql := range []string{
		`INSERT INTO instruments(symbol,name,market) VALUES('2330','台積電','twse')`,
		// Four sessions: one has its tape, one FinMind answered without trades.
		`INSERT INTO prices(symbol,date,close,volume,market,source,revision) SELECT '2330',d,1,1000,'twse','test',1
			FROM unnest('{2026-12-01,2026-12-02,2026-12-03,2026-12-04}'::date[]) d`,
		`INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockPriceTick','2330','2026-12-04','0','{"Time":"09:00:01","deal_price":1,"volume":1,"TickType":"1"}',1)`,
		`WITH j AS (INSERT INTO jobs(kind,state,params) VALUES('datasets','completed','{"datasets":["TaiwanStockPriceTick"],"symbols":["2330"]}') RETURNING id)
			INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,state) SELECT id,'2330','TaiwanStockPriceTick','2026-12-03','2026-12-03','no_data' FROM j`,
	} {
		if _, err = st.DB.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	ask := func() map[string]any {
		r := httptest.NewRequest("GET", "/api/v1/pine-tape/TWSE:2330?from=2026-11-28&to=2026-12-05&group=dates", nil)
		r.SetPathValue("symbol", "TWSE:2330")
		r = r.WithContext(context.WithValue(r.Context(), identityKey, identity{ID: uid, Role: "member", Status: "active"}))
		w := httptest.NewRecorder()
		s.pineTape(w, r)
		if w.Code != 200 {
			t.Fatalf("status %d: %s", w.Code, w.Body)
		}
		var body map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return body
	}
	first := ask()
	pending, _ := first["pending"].(map[string]any)
	if pending == nil || pending["days"] != 2.0 || pending["from"] != "2026-12-01" || pending["to"] != "2026-12-02" {
		t.Fatalf("pending %v", first["pending"])
	}
	if items := first["items"].([]any); len(items) != 1 {
		t.Fatalf("dates with a tape %v", items)
	}
	var params string
	var creator int64
	if err = st.DB.QueryRow(ctx, `SELECT params::text,created_by FROM jobs WHERE id=$1`, int64(pending["job"].(float64))).Scan(&params, &creator); err != nil {
		t.Fatal(err)
	}
	var queued map[string]any
	json.Unmarshal([]byte(params), &queued)
	if queued["start"] != "2026-12-01" || queued["end"] != "2026-12-02" || creator != uid {
		t.Fatalf("queued %s by %d", params, creator)
	}
	// The same request while the download waits reports it instead of a second one.
	again := ask()["pending"].(map[string]any)
	var jobs int
	st.DB.QueryRow(ctx, `SELECT count(*) FROM jobs WHERE state='queued'`).Scan(&jobs)
	if again["job"] != pending["job"] || jobs != 1 {
		t.Fatalf("second request %v, %d queued jobs", again, jobs)
	}
	// Once every session has its tape, nothing is pending.
	if _, err = st.DB.Exec(ctx, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockPriceTick','2330',d,'0','{"Time":"09:00:01","deal_price":1,"volume":1,"TickType":"2"}',1
		FROM unnest('{2026-12-01,2026-12-02}'::date[]) d`); err != nil {
		t.Fatal(err)
	}
	if done := ask(); done["pending"] != nil {
		t.Fatalf("pending after download %v", done["pending"])
	}
}
