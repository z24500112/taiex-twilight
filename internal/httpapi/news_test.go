package httpapi

import (
	"context"
	"net/http"
	"os"
	"testing"
	"time"
)

// 盤後總覽's news: the newest headlines of each feed for any member, and a
// feed that has failed for a while says why. The headlines are made up.
func TestNewsList(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	ctx := context.Background()
	resp, err := http.Get(f.srv.URL + "/api/v1/news")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 401 {
		t.Fatal("without a session", resp.StatusCode)
	}
	if _, err := f.app.S.DB.Exec(ctx, `
		INSERT INTO news_items(feed,external_id,title,url,publisher,published_at,stocks)
		SELECT 'tw',n::text,'示範要聞 '||n,'https://news.example/'||n,'鉅亨網',now()-n*interval '1 minute',
		 CASE WHEN n=1 THEN '[{"symbol":"2330","name":"示範甲"}]'::jsonb ELSE '[]' END FROM generate_series(1,55) n;
		INSERT INTO news_items(feed,external_id,title,url,publisher,published_at) VALUES
		 ('world','w1','示範國際','https://news.example/w1','丙報',now()-interval '2 hour');
		INSERT INTO news_feeds(feed,last_attempt_at,last_success_at,last_error,item_count) VALUES
		 ('tw',now(),now(),'',55),
		 ('world',now(),now()-interval '10 minute','Google 新聞暫時無法連線',1),
		 ('world_finance',now(),now()-interval '2 hour','鉅亨網回應 503',0)`); err != nil {
		t.Fatal(err)
	}
	status, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/news", nil)
	if status != 200 {
		t.Fatal(status, out)
	}
	feeds := out["feeds"].(map[string]any)
	feed := func(name string) map[string]any { return feeds[name].(map[string]any) }
	tw := feed("tw")["items"].([]any)
	first := tw[0].(map[string]any)
	if len(tw) != 50 || first["title"] != "示範要聞 1" || tw[49].(map[string]any)["title"] != "示範要聞 50" || first["url"] != "https://news.example/1" {
		t.Fatal(len(tw), first)
	}
	if stocks := first["stocks"].([]any); len(stocks) != 1 || stocks[0].(map[string]any)["symbol"] != "2330" {
		t.Fatal(first["stocks"])
	}
	if at, err := time.Parse(time.RFC3339, feed("tw")["updated_at"].(string)); err != nil || time.Since(at) > time.Minute || feed("tw")["error"] != "" {
		t.Fatal(feed("tw"))
	}
	// One missed read says nothing; two hours of them do.
	if feed("world")["error"] != "" || len(feed("world")["items"].([]any)) != 1 {
		t.Fatal(feed("world"))
	}
	if feed("world_finance")["error"] != "鉅亨網回應 503" || len(feed("world_finance")["items"].([]any)) != 0 {
		t.Fatal(feed("world_finance"))
	}
	if feed("advisor")["updated_at"] != nil || len(feed("advisor")["items"].([]any)) != 0 || out["interval_minutes"] != float64(10) {
		t.Fatal(feed("advisor"), out["interval_minutes"])
	}
	// 英文媒體 (user, 2026-12-21) is one of the feeds, read or not, and one
	// the table takes.
	if len(feeds) != 5 || feed("english")["updated_at"] != nil || len(feed("english")["items"].([]any)) != 0 {
		t.Fatal(feeds)
	}
	if _, err := f.app.S.DB.Exec(ctx, `INSERT INTO news_items(feed,external_id,title,url,published_at) VALUES ('english','e1','Sample headline','https://news.example/e1',now())`); err != nil {
		t.Fatal(err)
	}
}
