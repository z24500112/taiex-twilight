package news

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"twstock/internal/store"
)

// The headlines here are made up: the shapes are the sources', the words are not.

var now = time.Date(2026, 12, 20, 21, 0, 0, 0, time.FixedZone("CST", 8*3600))

func cnyesBody(items ...string) string {
	return `{"items":{"total":2,"data":[` + strings.Join(items, ",") + `]}}`
}

func cnyesItem(id int64, title, summary string, at time.Time, market, stock string) string {
	return fmt.Sprintf(`{"newsId":%d,"title":%q,"summary":%q,"publishAt":%d,"market":%s,"stock":%s,"categoryName":"台股新聞"}`,
		id, title, summary, at.Unix(), market, stock)
}

func rssBody(items ...string) string {
	return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>示範</title>` + strings.Join(items, "") + `</channel></rss>`
}

func rssItem(title, link, source string, at time.Time) string {
	return fmt.Sprintf(`<item><title>%s - %s</title><link>%s</link><pubDate>%s</pubDate><description>&lt;a href="x"&gt;y&lt;/a&gt;</description><source url="https://example.test">%s</source></item>`,
		title, source, link, at.UTC().Format(time.RFC1123), source)
}

func TestParseCnyes(t *testing.T) {
	body := cnyesBody(
		cnyesItem(11, "〈示範〉甲公司  營收創高", "第一行&#10;第二行 <b>粗體</b> &amp; 其他", now.Add(-time.Hour),
			`[{"code":"2330","name":"甲","symbol":"TWS:2330:STOCK"},{"code":"AAPL","name":"蘋果","symbol":"USS:AAPL:STOCK"}]`, `["2330","US-TSLA","00632R"]`),
		cnyesItem(12, "沒有標記", "", now.Add(-2*time.Hour), `null`, `[]`),
		cnyesItem(0, "沒有編號", "", now, `[]`, `[]`))
	items, err := ParseCnyes([]byte(body))
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 2 {
		t.Fatalf("items %d", len(items))
	}
	a := items[0]
	if a.ExternalID != "11" || a.Title != "〈示範〉甲公司 營收創高" || a.URL != CnyesArticle+"11" || a.Publisher != "鉅亨網" {
		t.Fatalf("%+v", a)
	}
	if a.Summary != "第一行 第二行 粗體 & 其他" {
		t.Fatalf("summary %q", a.Summary)
	}
	if strings.Join(a.Codes, ",") != "2330,00632R" {
		t.Fatalf("codes %v", a.Codes)
	}
	if !a.PublishedAt.Equal(now.Add(-time.Hour)) || len(items[1].Codes) != 0 {
		t.Fatalf("%+v", items)
	}
	if _, err := ParseCnyes([]byte(`<html>`)); err == nil || err.Error() != "鉅亨網的格式無法解析" {
		t.Fatal(err)
	}
}

func TestParseGoogleMergesOutlets(t *testing.T) {
	body := rssBody(
		rssItem("示範投顧：大盤 震盪整理", "https://news.google.com/rss/articles/b", "乙報", now.Add(-time.Hour)),
		rssItem("示範投顧：大盤震盪整理！", "https://news.google.com/rss/articles/a", "甲報", now.Add(-3*time.Hour)),
		rssItem("示範投顧：大盤震盪整理", "https://news.google.com/rss/articles/c", "乙報", now.Add(-2*time.Hour)),
		rssItem("另一則", "https://news.google.com/rss/articles/d", "丙報", now.Add(-30*time.Minute)),
		rssItem("沒有日期", "https://news.google.com/rss/articles/e", "丁報", time.Time{}))
	body = strings.Replace(body, "<pubDate>Mon, 01 Jan 0001 00:00:00 UTC</pubDate>", "<pubDate>不是日期</pubDate>", 1)
	items, err := ParseGoogle([]byte(body))
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 2 {
		t.Fatalf("items %+v", items)
	}
	if items[0].Title != "另一則" || items[0].Publisher != "丙報" {
		t.Fatalf("%+v", items[0])
	}
	merged := items[1]
	// The earliest outlet's headline and link; the outlets that carried it.
	if merged.Title != "示範投顧：大盤震盪整理！" || merged.URL != "https://news.google.com/rss/articles/a" || merged.Publisher != "甲報 等 2 家" ||
		!merged.PublishedAt.Equal(now.Add(-3*time.Hour)) || merged.ExternalID != "title:"+TitleKey("示範投顧：大盤震盪整理") {
		t.Fatalf("%+v", merged)
	}
	if TitleKey("ＡＢＣ　１２３，台股！") != "abc123台股" {
		t.Fatal(TitleKey("ＡＢＣ　１２３，台股！"))
	}
}

// sources serves stand-ins for the four feeds; fail names the paths that answer 500.
func sources(t *testing.T, fail map[string]bool) (*httptest.Server, *atomic.Int32) {
	var hits atomic.Int32
	mux := http.NewServeMux()
	reply := func(path, kind, body string) {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			if r.Header.Get("User-Agent") != userAgent {
				t.Errorf("user agent %q", r.Header.Get("User-Agent"))
			}
			if fail[path] {
				http.Error(w, "busy", 500)
				return
			}
			w.Header().Set("Content-Type", kind)
			fmt.Fprint(w, body)
		})
	}
	tagged := `[{"code":"2330","name":"甲","symbol":"TWS:2330:STOCK"},{"code":"9999","name":"不在名單","symbol":"TWS:9999:STOCK"}]`
	reply("/cnyes/tw_quo", "application/json", cnyesBody(cnyesItem(1, "盤勢一", "", now.Add(-time.Hour), tagged, `[]`), cnyesItem(2, "盤勢二", "", now.Add(-3*time.Hour), `[]`, `[]`)))
	reply("/cnyes/tw_stock", "application/json", cnyesBody(cnyesItem(2, "盤勢二", "", now.Add(-3*time.Hour), `[]`, `[]`), cnyesItem(3, "個股三", "", now.Add(-2*time.Hour), `[]`, `["2317"]`)))
	reply("/cnyes/wd_macro", "application/json", cnyesBody(cnyesItem(4, "國際四", "", now.Add(-time.Hour), `[]`, `[]`)))
	reply("/cnyes/us_stock", "application/json", cnyesBody(cnyesItem(5, "美股五", "", now.Add(-2*time.Hour), `[]`, `[]`)))
	reply("/google/search", "application/xml", rssBody(
		rssItem("投顧看法", "https://news.google.com/rss/articles/s1", "甲報", now.Add(-time.Hour)),
		rssItem("八天前的看法", "https://news.google.com/rss/articles/s2", "乙報", now.Add(-8*24*time.Hour))))
	// The world section answers through a redirect, as Google's does.
	mux.HandleFunc("/google/world", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/google/world-final", http.StatusFound)
	})
	reply("/google/world-final", "application/xml", rssBody(rssItem("國際要聞", "https://news.google.com/rss/articles/w1", "丙報", now.Add(-time.Hour))))
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	old := []string{CnyesList, GoogleSearch, GoogleWorld}
	CnyesList, GoogleSearch, GoogleWorld = server.URL+"/cnyes/", server.URL+"/google/search", server.URL+"/google/world"
	t.Cleanup(func() { CnyesList, GoogleSearch, GoogleWorld = old[0], old[1], old[2] })
	return server, &hits
}

func TestFetchFeeds(t *testing.T) {
	sources(t, nil)
	client := &http.Client{Timeout: 5 * time.Second}
	ids := func(feed string) string {
		items, err := Fetch(context.Background(), client, feed, now)
		if err != nil {
			t.Fatal(feed, err)
		}
		var out []string
		for _, item := range items {
			out = append(out, item.Title)
		}
		return strings.Join(out, ",")
	}
	// 鉅亨網's two categories merged once each, newest first.
	if got := ids(TW); got != "盤勢一,個股三,盤勢二" {
		t.Fatal(got)
	}
	if got := ids(WorldFinance); got != "國際四,美股五" {
		t.Fatal(got)
	}
	// 投顧觀點 keeps a week.
	if got := ids(Advisor); got != "投顧看法" {
		t.Fatal(got)
	}
	if got := ids(World); got != "國際要聞" {
		t.Fatal(got)
	}
}

func testStore(t *testing.T) *store.Store {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	ctx := context.Background()
	admin, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	schema := fmt.Sprintf("twstock_news_test_%d", time.Now().UnixNano())
	quoted := pgx.Identifier{schema}.Sanitize()
	if _, err = admin.Exec(ctx, "CREATE SCHEMA "+quoted); err != nil {
		t.Fatal(err)
	}
	u, _ := url.Parse(dsn)
	q := u.Query()
	q.Set("search_path", schema)
	u.RawQuery = q.Encode()
	s, err := store.Open(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.DB.Close(); admin.Exec(ctx, "DROP SCHEMA "+quoted+" CASCADE"); admin.Close() })
	return s
}

func TestPollSavesEachFeedOnItsOwn(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('2330','示範甲','twse','stock','2000-01-01'),('2317','示範乙','twse','stock','2000-01-01')`); err != nil {
		t.Fatal(err)
	}
	// A headline past the fourteen days goes; one of the feed's own stays.
	if _, err := s.DB.Exec(ctx, `INSERT INTO news_items(feed,external_id,title,url,published_at) VALUES
		('world','old','十五天前','https://x.test/old',$1),('world','kept','十天前','https://x.test/kept',$2)`, now.AddDate(0, 0, -15), now.AddDate(0, 0, -10)); err != nil {
		t.Fatal(err)
	}
	sources(t, map[string]bool{"/cnyes/us_stock": true})
	p := &Poller{S: s, Client: &http.Client{Timeout: 5 * time.Second}, Now: func() time.Time { return now }}
	errs := p.Poll(ctx)
	if errs[TW] != nil || errs[Advisor] != nil || errs[World] != nil || errs[WorldFinance] == nil || errs[WorldFinance].Error() != "鉅亨網回應 500" {
		t.Fatal(errs)
	}
	count := func(feed string) (n int) {
		s.DB.QueryRow(ctx, `SELECT count(*) FROM news_items WHERE feed=$1`, feed).Scan(&n)
		return
	}
	if count(TW) != 3 || count(Advisor) != 1 || count(WorldFinance) != 0 || count(World) != 2 {
		t.Fatal(count(TW), count(Advisor), count(WorldFinance), count(World))
	}
	// Only the listed stocks a source tags, with the site's names.
	var stocks []Stock
	var raw []byte
	if err := s.DB.QueryRow(ctx, `SELECT stocks FROM news_items WHERE feed='tw' AND external_id='1'`).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	json.Unmarshal(raw, &stocks)
	if len(stocks) != 1 || stocks[0] != (Stock{"2330", "示範甲"}) {
		t.Fatal(string(raw))
	}
	if err := s.DB.QueryRow(ctx, `SELECT stocks FROM news_items WHERE feed='tw' AND external_id='3'`).Scan(&raw); err != nil || string(raw) != `[{"name": "示範乙", "symbol": "2317"}]` {
		t.Fatal(string(raw), err)
	}
	type state struct {
		success *time.Time
		reason  string
		count   int
	}
	feedState := func(feed string) (st state) {
		if err := s.DB.QueryRow(ctx, `SELECT last_success_at,last_error,item_count FROM news_feeds WHERE feed=$1`, feed).Scan(&st.success, &st.reason, &st.count); err != nil {
			t.Fatal(feed, err)
		}
		return
	}
	if st := feedState(WorldFinance); st.success != nil || st.reason != "鉅亨網回應 500" {
		t.Fatalf("%+v", st)
	}
	if st := feedState(TW); st.success == nil || st.reason != "" || st.count != 3 {
		t.Fatalf("%+v", st)
	}
	// The next read updates what it finds again and clears the reason.
	sources(t, nil)
	if errs := p.Poll(ctx); errs[WorldFinance] != nil {
		t.Fatal(errs)
	}
	if count(TW) != 3 || count(WorldFinance) != 2 {
		t.Fatal(count(TW), count(WorldFinance))
	}
	if st := feedState(WorldFinance); st.success == nil || st.reason != "" {
		t.Fatalf("%+v", st)
	}
}
