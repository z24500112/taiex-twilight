package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
	"twstock/internal/security"
	"twstock/internal/store"
)

// Opt-in disposable UI acceptance server. No production schema or token is used.
func TestSponsorPreview(t *testing.T) {
	if os.Getenv("SPONSOR_PREVIEW") != "1" {
		t.Skip("opt-in isolated UI preview")
	}
	ctx := context.Background()
	database := os.Getenv("TEST_DATABASE_URL")
	if database == "" {
		t.Fatal("TEST_DATABASE_URL required")
	}
	admin, e := pgxpool.New(ctx, database)
	if e != nil {
		t.Fatal(e)
	}
	defer admin.Close()
	schema := fmt.Sprintf("twstock_preview_%d", time.Now().UnixNano())
	quoted := pgx.Identifier{schema}.Sanitize()
	if _, e = admin.Exec(ctx, "CREATE SCHEMA "+quoted); e != nil {
		t.Fatal(e)
	}
	defer admin.Exec(ctx, "DROP SCHEMA "+quoted+" CASCADE")
	u, _ := url.Parse(database)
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
	hash, _ := security.Password("PreviewLocal123!")
	if _, e = s.DB.Exec(ctx, "INSERT INTO users(username,password_hash,status) VALUES('preview',$1,'active')", hash); e != nil {
		t.Fatal(e)
	}
	now := store.TaipeiNow()
	day := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location())
	date := day.Format("2006-01-02")
	for i := 0; i < 45; i++ {
		symbol := fmt.Sprint(2300 + i)
		if i == 44 {
			symbol = "0050"
		}
		kind := "stock"
		if symbol == "0050" {
			kind = "etf"
		}
		market := "twse"
		if i%3 == 0 {
			market = "tpex"
		}
		industry := []string{"半導體業", "電子零組件", "金融保險", "電腦週邊"}[i%4]
		if _, e = s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind,industry) VALUES($1,$2,$3,$4,$5)`, symbol, "測試標的 "+symbol, market, kind, industry); e != nil {
			t.Fatal(e)
		}
		rate := float64(i%19 - 9)
		value := 100. + float64(i)
		payload, _ := json.Marshal(map[string]any{"symbol": symbol, "name": "測試標的 " + symbol, "market": market, "kind": kind, "industry": industry, "trading_date": date, "source_time": day.Add(13*time.Hour + 30*time.Minute), "fetched_at": now, "close": value, "open": value - 1, "high": value + 5, "low": value - 3, "change": rate, "change_rate": rate, "average": value - 0.5, "total_volume": int64(1234567 + i*100000), "total_amount": float64(300000000 + i*10000000), "volume_ratio": 1.23, "buy_price": value - 0.5, "sell_price": value, "buy_volume": 1500, "sell_volume": 2000})
		if _, e = s.DB.Exec(ctx, `INSERT INTO realtime_quotes VALUES($1,$2,$3,$3,$4)`, symbol, date, now, payload); e != nil {
			t.Fatal(e)
		}
		s.DB.Exec(ctx, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockMarketValue',$1,$2,'0',jsonb_build_object('market_value',$3::numeric),1)`, symbol, date, 1000000000+i*1000000)
	}
	if _, e = s.DB.Exec(ctx, `INSERT INTO watchlists(user_id,symbol) SELECT id,'2330' FROM users WHERE username='preview'; UPDATE providers SET sponsor_verified=true,enabled=false; INSERT INTO realtime_state(id,value) VALUES('collector','{"state":"preview","message":"隔離驗收環境：所有價量均為測試資料，非真實行情。"}')`); e != nil {
		t.Fatal(e)
	}
	batch := &pgx.Batch{}
	for d := 4; d >= 0; d-- {
		dateDay := day.AddDate(0, 0, -d)
		for i := 0; i <= 270; i++ {
			if i >= 50 && i < 55 {
				continue
			}
			minute := dateDay.Add(9*time.Hour + time.Duration(i)*time.Minute)
			price := 100. + float64(d) + math.Sin(float64(i)/17)*3
			batch.Queue(`INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision) VALUES('2330',$1,$2,'regular',$3,$4,$5,$6,$7,1)`, dateDay.Format("2006-01-02"), minute, price, price+0.7, price-0.4, price+0.2, 1000+i*123)
		}
		batch.Queue(`INSERT INTO official_minute_days(symbol,date,row_count,revision) VALUES('2330',$1,266,1)`, dateDay.Format("2006-01-02"))
	}
	for month := 1; month <= 12; month++ {
		payload, _ := json.Marshal(map[string]any{"stock_id": "2330", "date": fmt.Sprintf("2025-%02d-10", month), "revenue_year": 2025, "revenue_month": month, "revenue": 1000000000 + month*20000000})
		batch.Queue(`INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockMonthRevenue','2330',$1,'0',$2,1)`, fmt.Sprintf("2025-%02d-10", month), payload)
	}
	if e = s.DB.SendBatch(ctx, batch).Close(); e != nil {
		t.Fatal(e)
	}
	app := &Server{S: s, Vault: vault, WebDir: "/preview-web"}
	done := make(chan struct{})
	var once sync.Once
	mux := http.NewServeMux()
	mux.Handle("/", app.Handler())
	mux.HandleFunc("POST /__qa/finish", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204); once.Do(func() { close(done) }) })
	server := &http.Server{Addr: ":8080", Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if err := server.ListenAndServe(); err != http.ErrServerClosed {
			t.Log(err)
			once.Do(func() { close(done) })
		}
	}()
	t.Log("Synthetic UI preview http://127.0.0.1:8081 — preview / PreviewLocal123!")
	select {
	case <-done:
	case <-time.After(45 * time.Minute):
	}
	server.Shutdown(ctx)
}
