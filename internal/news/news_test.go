package news

import (
	"context"
	"encoding/json"
	"errors"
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

// googleItem is an item as Google 新聞 writes it: the outlet after the
// headline and in <source>, a description of links.
func googleItem(title, link, source string, at time.Time) string {
	return fmt.Sprintf(`<item><title>%s - %s</title><link>%s</link><pubDate>%s</pubDate><description>&lt;a href="x"&gt;y&lt;/a&gt;</description><source url="https://example.test">%s</source></item>`,
		title, source, link, at.UTC().Format(time.RFC1123), source)
}

// siteItem is an item of a site's own RSS; date is written as the site writes it.
func siteItem(title, link, date, description string) string {
	return fmt.Sprintf(`<item><title><![CDATA[%s]]></title><link>%s</link><pubDate>%s</pubDate><description><![CDATA[%s]]></description></item>`,
		title, link, date, description)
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

func TestGoogleOutletsMerge(t *testing.T) {
	body := rssBody(
		googleItem("示範投顧：大盤 震盪整理", "https://news.google.com/rss/articles/b", "乙報", now.Add(-time.Hour)),
		googleItem("示範投顧：大盤震盪整理！", "https://news.google.com/rss/articles/a", "甲報", now.Add(-3*time.Hour)),
		googleItem("示範投顧：大盤震盪整理", "https://news.google.com/rss/articles/c", "乙報", now.Add(-2*time.Hour)),
		googleItem("另一則", "https://news.google.com/rss/articles/d", "丙報", now.Add(-30*time.Minute)),
		strings.Replace(googleItem("沒有日期", "https://news.google.com/rss/articles/e", "丁報", now), now.UTC().Format(time.RFC1123), "不是日期", 1))
	parsed, err := ParseRSS([]byte(body), Source{Name: "Google 新聞", Kind: "google"}, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(parsed) != 4 || parsed[0].Publisher != "乙報" || parsed[0].Title != "示範投顧：大盤 震盪整理" || parsed[0].Summary != "" {
		t.Fatalf("%+v", parsed)
	}
	items := merge(parsed)
	if len(items) != 2 || items[0].Title != "另一則" || items[0].Publisher != "丙報" {
		t.Fatalf("%+v", items)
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

// The sites write their dates their own ways; old, undated and far-off
// headlines are left out, and a description is a summary when it says something.
func TestParseSiteRSS(t *testing.T) {
	body := rssBody(
		siteItem("示範盤勢", "https://site.test/a", "Sun, 20 Dec 2026 12:00:00 GMT", "<p>受惠示範族群，大盤收高，<img src=x>成交量放大。</p>"),
		siteItem("示範快訊", "https://site.test/b", "Sun, 20 Dec 2026 11:30 GMT", "內文連結"),
		siteItem("示範工商", "https://site.test/c", "2026-12-20T17:29:25", "示範工商"),
		siteItem("十五天前", "https://site.test/d", "Sat, 05 Dec 2026 12:00:00 +0800", "x"),
		siteItem("", "", "Thu, 01 Jan 1970 08:00:00 +0800", ""),
		siteItem("明天以後", "https://site.test/e", "Wed, 23 Dec 2026 12:00:00 +0800", "x"),
		siteItem("沒有連結", "", "Sun, 20 Dec 2026 12:00:00 GMT", "x"))
	items, err := ParseRSS([]byte(body), Source{Name: "示範報", Kind: "rss"}, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 3 {
		t.Fatalf("%+v", items)
	}
	a, b, c := items[0], items[1], items[2]
	if a.Publisher != "示範報" || a.ExternalID != "link:https://site.test/a" || a.Summary != "受惠示範族群，大盤收高， 成交量放大。" || !a.PublishedAt.Equal(time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)) {
		t.Fatalf("%+v", a)
	}
	// 「內文連結」 and a description repeating the headline are no summary.
	if b.Summary != "" || !b.PublishedAt.Equal(time.Date(2026, 12, 20, 11, 30, 0, 0, time.UTC)) || c.Summary != "" {
		t.Fatalf("%+v %+v", b, c)
	}
	// 工商時報 writes Taipei's time without a zone; Investing.com writes UTC.
	if !c.PublishedAt.Equal(time.Date(2026, 12, 20, 9, 29, 25, 0, time.UTC)) {
		t.Fatal(c.PublishedAt)
	}
	utc, err := ParseRSS([]byte(rssBody(siteItem("示範英文", "https://site.test/f", "2026-12-20 12:18:20", ""))), Source{Name: "Investing.com", Kind: "rss", Zone: time.UTC}, now)
	if err != nil || len(utc) != 1 || !utc[0].PublishedAt.Equal(time.Date(2026, 12, 20, 12, 18, 20, 0, time.UTC)) {
		t.Fatal(utc, err)
	}
	// A quiet source whose every headline is old is not a broken one.
	if items, err := ParseRSS([]byte(rssBody(siteItem("舊聞", "https://site.test/g", "Sat, 05 Dec 2026 12:00:00 +0800", ""))), Source{Name: "示範報", Kind: "rss"}, now); err != nil || len(items) != 0 {
		t.Fatal(items, err)
	}
	if _, err := ParseRSS([]byte(rssBody(siteItem("", "", "", ""))), Source{Name: "示範報", Kind: "rss"}, now); err == nil || err.Error() != "示範報的格式無法解析" {
		t.Fatal(err)
	}
	// 自由時報 once wrote a backspace into a description; the feed still reads.
	ltn := rssBody(siteItem("示範國際", "https://site.test/ltn", "Mon, 21 Dec 2026 11:48:59 +0800", "示範摘要，含一個退格字元\b（圖：示範）"))
	if items, err := ParseRSS([]byte(ltn), Source{Name: "自由時報", Kind: "rss"}, now.Add(24*time.Hour)); err != nil || len(items) != 1 || items[0].Summary != "示範摘要，含一個退格字元（圖：示範）" {
		t.Fatal(items, err)
	}
	// 紐約時報 writes an empty <atom:link/> after the link.
	nyt := `<?xml version="1.0"?><rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><item><title>World news</title><link>https://nyt.test/1</link><atom:link href="https://nyt.test/1" rel="standout"/><pubDate>Sun, 20 Dec 2026 10:00:16 +0000</pubDate></item></channel></rss>`
	if items, err := ParseRSS([]byte(nyt), Source{Name: "紐約時報", Kind: "rss"}, now); err != nil || len(items) != 1 || items[0].URL != "https://nyt.test/1" {
		t.Fatal(items, err)
	}
	if _, err := ParseRSS([]byte(`<html><body>`), Source{Name: "示範報", Kind: "rss"}, now); err == nil {
		t.Fatal("broken XML")
	}
}

// A piece 鉅亨網 and another site both carry: one headline, 鉅亨網's id and
// tagged stocks kept, the earliest outlet first.
func TestMergeAcrossSources(t *testing.T) {
	items := merge([]Item{
		{ExternalID: "77", Title: "示範：外資連三買", Publisher: "鉅亨網", URL: "https://cnyes.test/77", PublishedAt: now.Add(-time.Hour), Codes: []string{"2330"}},
		{ExternalID: "link:https://y.test/1", Title: "示範：外資連三買！", Publisher: "Yahoo股市", URL: "https://y.test/1", Summary: "示範摘要，說明外資連續三天買超。", PublishedAt: now.Add(-2 * time.Hour)},
	})
	if len(items) != 1 {
		t.Fatalf("%+v", items)
	}
	m := items[0]
	if m.ExternalID != "77" || m.URL != "https://y.test/1" || m.Publisher != "Yahoo股市 等 2 家" || strings.Join(m.Codes, ",") != "2330" || m.Summary == "" {
		t.Fatalf("%+v", m)
	}
}

// sources serves stand-ins for every feed; fail names the paths that answer 500.
func sources(t *testing.T, fail map[string]bool) {
	t.Helper()
	mux := http.NewServeMux()
	reply := func(path, kind, body string) {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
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
	at := func(d time.Duration) string { return now.Add(-d).UTC().Format(time.RFC1123) }
	tagged := `[{"code":"2330","name":"甲","symbol":"TWS:2330:STOCK"},{"code":"9999","name":"不在名單","symbol":"TWS:9999:STOCK"}]`
	reply("/cnyes/tw_quo", "application/json", cnyesBody(cnyesItem(1, "盤勢一", "", now.Add(-time.Hour), tagged, `[]`), cnyesItem(2, "盤勢二", "", now.Add(-3*time.Hour), `[]`, `[]`)))
	reply("/cnyes/tw_stock", "application/json", cnyesBody(cnyesItem(2, "盤勢二", "", now.Add(-3*time.Hour), `[]`, `[]`), cnyesItem(3, "個股三", "", now.Add(-2*time.Hour), `[]`, `["2317"]`)))
	reply("/site/tw", "application/xml", rssBody(siteItem("盤勢一", "https://site.test/tw1", at(4*time.Hour), ""), siteItem("網站四", "https://site.test/tw4", at(30*time.Minute), "")))
	reply("/cnyes/wd_macro", "application/json", cnyesBody(cnyesItem(4, "國際四", "", now.Add(-time.Hour), `[]`, `[]`)))
	reply("/cnyes/us_stock", "application/json", cnyesBody(cnyesItem(5, "美股五", "", now.Add(-2*time.Hour), `[]`, `[]`)))
	reply("/google/search", "application/xml", rssBody(
		googleItem("投顧看法", "https://news.google.com/rss/articles/s1", "甲報", now.Add(-time.Hour)),
		googleItem("八天前的看法", "https://news.google.com/rss/articles/s2", "乙報", now.Add(-8*24*time.Hour))))
	reply("/site/research", "application/xml", rssBody(siteItem("分析師看法", "https://site.test/r1", at(2*time.Hour), "")))
	// The world section answers through a redirect, as Google's does.
	mux.HandleFunc("/google/world", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/google/world-final", http.StatusFound)
	})
	reply("/google/world-final", "application/xml", rssBody(googleItem("國際要聞", "https://news.google.com/rss/articles/w1", "丙報", now.Add(-time.Hour))))
	reply("/site/en1", "application/xml", rssBody(siteItem("Markets rally", "https://en.test/1", at(time.Hour), "Stocks rose on Friday as investors weighed new data.")))
	reply("/site/en2", "application/xml", rssBody(siteItem("World leaders meet", "https://en.test/2", at(3*time.Hour), "")))
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	old := Sources
	u := server.URL
	Sources = map[string][]Source{
		Advisor:      {{Name: "Google 新聞", URL: u + "/google/search", Kind: "google"}, {Name: "示範研究", URL: u + "/site/research", Kind: "rss"}},
		TW:           {{Name: "鉅亨網", URL: u + "/cnyes/tw_quo", Kind: "cnyes"}, {Name: "鉅亨網", URL: u + "/cnyes/tw_stock", Kind: "cnyes"}, {Name: "示範網站", URL: u + "/site/tw", Kind: "rss"}},
		WorldFinance: {{Name: "鉅亨網", URL: u + "/cnyes/wd_macro", Kind: "cnyes"}, {Name: "鉅亨網", URL: u + "/cnyes/us_stock", Kind: "cnyes"}},
		World:        {{Name: "Google 新聞", URL: u + "/google/world", Kind: "google"}},
		English:      {{Name: "CNBC", URL: u + "/site/en1", Kind: "rss"}, {Name: "BBC", URL: u + "/site/en2", Kind: "rss"}},
	}
	t.Cleanup(func() { Sources = old })
}

func TestFetchFeeds(t *testing.T) {
	sources(t, nil)
	client := &http.Client{Timeout: 5 * time.Second}
	titles := func(feed string) string {
		items, err := Fetch(context.Background(), client, feed, now)
		if err != nil {
			t.Fatal(feed, err)
		}
		var out []string
		for _, item := range items {
			out = append(out, item.Title+"/"+item.Publisher)
		}
		return strings.Join(out, ",")
	}
	// 鉅亨網's two categories once each, newest first; the site carried
	// 盤勢一 first, so it is the site's, at the site's time.
	if got := titles(TW); got != "網站四/示範網站,個股三/鉅亨網,盤勢二/鉅亨網,盤勢一/示範網站 等 2 家" {
		t.Fatal(got)
	}
	if got := titles(WorldFinance); got != "國際四/鉅亨網,美股五/鉅亨網" {
		t.Fatal(got)
	}
	// 投顧觀點 keeps a week.
	if got := titles(Advisor); got != "投顧看法/甲報,分析師看法/示範研究" {
		t.Fatal(got)
	}
	if got := titles(World); got != "國際要聞/丙報" {
		t.Fatal(got)
	}
	if got := titles(English); got != "Markets rally/CNBC,World leaders meet/BBC" {
		t.Fatal(got)
	}
}

// A source that cannot be read leaves the feed what the others gave; only
// when none can be read does the feed fail.
func TestFetchWhenSourcesFail(t *testing.T) {
	sources(t, map[string]bool{"/site/tw": true, "/cnyes/wd_macro": true, "/cnyes/us_stock": true, "/site/en1": true, "/site/en2": true})
	client := &http.Client{Timeout: 5 * time.Second}
	items, err := Fetch(context.Background(), client, TW, now)
	var partial *PartialError
	if !errors.As(err, &partial) || err.Error() != "示範網站暫時讀不到" || len(items) != 3 {
		t.Fatal(items, err)
	}
	// Both of 鉅亨網's categories down is one source down.
	if items, err := Fetch(context.Background(), client, WorldFinance, now); items != nil || err == nil || err.Error() != "鉅亨網回應 500" {
		t.Fatal(items, err)
	}
	if items, err := Fetch(context.Background(), client, English, now); items != nil || err == nil || err.Error() != "所有來源暫時都讀不到" {
		t.Fatal(items, err)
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
	sources(t, map[string]bool{"/cnyes/us_stock": true, "/cnyes/wd_macro": true, "/site/research": true})
	p := &Poller{S: s, Client: &http.Client{Timeout: 5 * time.Second}, Now: func() time.Time { return now }}
	errs := p.Poll(ctx)
	var partial *PartialError
	if errs[TW] != nil || errs[World] != nil || errs[English] != nil || !errors.As(errs[Advisor], &partial) ||
		errs[WorldFinance] == nil || errs[WorldFinance].Error() != "鉅亨網回應 500" {
		t.Fatal(errs)
	}
	count := func(feed string) (n int) {
		s.DB.QueryRow(ctx, `SELECT count(*) FROM news_items WHERE feed=$1`, feed).Scan(&n)
		return
	}
	if count(TW) != 4 || count(Advisor) != 1 || count(WorldFinance) != 0 || count(World) != 2 || count(English) != 2 {
		t.Fatal(count(TW), count(Advisor), count(WorldFinance), count(World), count(English))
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
	// A source missing counts the feed read, and says which one.
	if st := feedState(Advisor); st.success == nil || st.reason != "示範研究暫時讀不到" || st.count != 1 {
		t.Fatalf("%+v", st)
	}
	if st := feedState(TW); st.success == nil || st.reason != "" || st.count != 4 {
		t.Fatalf("%+v", st)
	}
	// The next read updates what it finds again and clears the reasons.
	sources(t, nil)
	if errs := p.Poll(ctx); errs[WorldFinance] != nil || errs[Advisor] != nil {
		t.Fatal(errs)
	}
	if count(TW) != 4 || count(WorldFinance) != 2 || count(Advisor) != 2 {
		t.Fatal(count(TW), count(WorldFinance), count(Advisor))
	}
	if st := feedState(WorldFinance); st.success == nil || st.reason != "" {
		t.Fatalf("%+v", st)
	}
	if st := feedState(Advisor); st.reason != "" {
		t.Fatalf("%+v", st)
	}
}
