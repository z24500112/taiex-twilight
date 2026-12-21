// Package news reads the headlines 盤後總覽 lists above 市場觀察 (user,
// 2026-12-20): 投顧新聞 (台股) and 國際新聞 (全世界), each feed gathered
// from the sources the user picked (Sources). A piece several sources carry
// is one headline, the earliest. Only a headline, the short summary a source
// gives and the link are kept; the article stays at its source.
package news

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
)

// The feeds, as news_items.feed names them.
const (
	Advisor      = "advisor"       // 投顧觀點
	TW           = "tw"            // 台股要聞
	WorldFinance = "world_finance" // 國際財經
	World        = "world"         // 國際要聞
	English      = "english"       // 英文媒體
)

// Feeds in the order they are read.
var Feeds = []string{Advisor, TW, WorldFinance, World, English}

// Source is one place a feed reads: 鉅亨網's news list (cnyes), Google
// 新聞's feed (google: the outlet in each item) or a site's own RSS (rss:
// Name is the outlet). Zone is the time of dates written without one.
type Source struct {
	Name string
	URL  string
	Kind string
	Zone *time.Location
}

const (
	cnyesBase = "https://api.cnyes.com/media/api/v1/newslist/category/"
	google    = "https://news.google.com/rss/"
	googleTW  = "&hl=zh-TW&gl=TW&ceid=TW:zh-Hant"
)

// CnyesArticle is where a 鉅亨網 news id is read.
var CnyesArticle = "https://news.cnyes.com/news/id/"

// Sources are the user's picks (2026-12-20); tests replace them. 聯合新聞網's
// 國際 feed, also picked, sends items without titles or links and is left out.
var Sources = map[string][]Source{
	Advisor: {
		{Name: "Google 新聞", URL: google + "search?q=" + url.QueryEscape("投顧 台股 when:7d") + googleTW, Kind: "google"},
		{Name: "Yahoo股市", URL: "https://tw.stock.yahoo.com/rss?category=research", Kind: "rss"},
	},
	TW: {
		{Name: "鉅亨網", URL: cnyesBase + "tw_quo?limit=30", Kind: "cnyes"},
		{Name: "鉅亨網", URL: cnyesBase + "tw_stock?limit=30", Kind: "cnyes"},
		{Name: "Yahoo股市", URL: "https://tw.stock.yahoo.com/rss?category=tw-market", Kind: "rss"},
		{Name: "經濟日報", URL: "https://money.udn.com/rssfeed/news/1001/5590?ch=money", Kind: "rss"},
		{Name: "MoneyDJ", URL: "https://www.moneydj.com/KMDJ/RssCenter.aspx?svc=NR&fno=1&arg=MB010000", Kind: "rss"},
		{Name: "工商時報", URL: "https://www.ctee.com.tw/rss_web/livenews/stock", Kind: "rss"},
	},
	WorldFinance: {
		{Name: "鉅亨網", URL: cnyesBase + "wd_macro?limit=30", Kind: "cnyes"},
		{Name: "鉅亨網", URL: cnyesBase + "us_stock?limit=30", Kind: "cnyes"},
		{Name: "Yahoo股市", URL: "https://tw.stock.yahoo.com/rss?category=intl-markets", Kind: "rss"},
	},
	World: {
		{Name: "Google 新聞", URL: google + "headlines/section/topic/WORLD?" + googleTW[1:], Kind: "google"},
		{Name: "BBC 中文", URL: "https://feeds.bbci.co.uk/zhongwen/trad/rss.xml", Kind: "rss"},
		{Name: "自由時報", URL: "https://news.ltn.com.tw/rss/world.xml", Kind: "rss"},
	},
	English: {
		{Name: "CNBC", URL: "https://www.cnbc.com/id/100727362/device/rss/rss.html", Kind: "rss"},
		{Name: "CNBC", URL: "https://www.cnbc.com/id/100003114/device/rss/rss.html", Kind: "rss"},
		{Name: "BBC", URL: "https://feeds.bbci.co.uk/news/world/rss.xml", Kind: "rss"},
		{Name: "BBC", URL: "https://feeds.bbci.co.uk/news/business/rss.xml", Kind: "rss"},
		{Name: "MarketWatch", URL: "https://feeds.marketwatch.com/marketwatch/topstories/", Kind: "rss"},
		{Name: "Investing.com", URL: "https://www.investing.com/rss/news_25.rss", Kind: "rss", Zone: time.UTC},
		{Name: "紐約時報", URL: "https://rss.nytimes.com/services/xml/rss/nyt/World.xml", Kind: "rss"},
		{Name: "衛報", URL: "https://www.theguardian.com/world/rss", Kind: "rss"},
	},
}

// AdvisorDays is how far back 投顧觀點 goes: the search also finds older pieces.
const AdvisorDays = 7

const (
	maxBody    = 4 << 20
	maxTitle   = 200
	maxSummary = 150
	maxURL     = 2000
	userAgent  = "TWStock-Local/1.0"
)

var taipei = func() *time.Location {
	if l, err := time.LoadLocation("Asia/Taipei"); err == nil {
		return l
	}
	return time.FixedZone("CST", 8*3600)
}()

// Stock is a listed stock a headline is about.
type Stock struct {
	Symbol string `json:"symbol"`
	Name   string `json:"name"`
}

// Item is one headline.
type Item struct {
	ExternalID  string
	Title       string
	Summary     string
	URL         string
	Publisher   string
	PublishedAt time.Time
	// Codes are the Taiwan stock codes the source tags, checked against the
	// listed stocks before they are kept.
	Codes []string
}

// SourceError is a failed read, said shortly enough for the page.
type SourceError struct{ Text string }

func (e *SourceError) Error() string { return e.Text }

// Fetch reads one feed from all its sources. A source that cannot be read
// is left out and named in the error returned beside what the others gave;
// only when none can be read is there nothing.
func Fetch(ctx context.Context, client *http.Client, feed string, now time.Time) ([]Item, error) {
	sources, ok := Sources[feed]
	if !ok {
		return nil, fmt.Errorf("沒有這個新聞來源：%s", feed)
	}
	var all []Item
	var failed []string
	var firstErr error
	for _, src := range sources {
		items, err := fetchSource(ctx, client, src, now)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if firstErr == nil {
				firstErr = err
			}
			if !contains(failed, src.Name) {
				failed = append(failed, src.Name)
			}
			continue
		}
		all = append(all, items...)
	}
	items := merge(all)
	if feed == Advisor {
		kept := items[:0]
		for _, item := range items {
			if now.Sub(item.PublishedAt) <= AdvisorDays*24*time.Hour {
				kept = append(kept, item)
			}
		}
		items = kept
	}
	switch {
	case len(failed) == 0:
		return items, nil
	case len(failed) == len(uniqueNames(sources)):
		if len(failed) == 1 {
			return nil, firstErr
		}
		return nil, &SourceError{"所有來源暫時都讀不到"}
	default:
		return items, &PartialError{Sources: failed}
	}
}

// PartialError names the sources a feed could not read this time; the
// feed still has what the others gave.
type PartialError struct{ Sources []string }

func (e *PartialError) Error() string { return strings.Join(e.Sources, "、") + "暫時讀不到" }

func uniqueNames(sources []Source) []string {
	var out []string
	for _, s := range sources {
		if !contains(out, s.Name) {
			out = append(out, s.Name)
		}
	}
	return out
}

func fetchSource(ctx context.Context, client *http.Client, src Source, now time.Time) ([]Item, error) {
	body, err := get(ctx, client, src.URL, src.Name)
	if err != nil {
		return nil, err
	}
	if src.Kind == "cnyes" {
		return ParseCnyes(body)
	}
	return ParseRSS(body, src, now)
}

func get(ctx context.Context, client *http.Client, address, name string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", address, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", userAgent)
	resp, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, &SourceError{name + "暫時無法連線"}
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		io.Copy(io.Discard, io.LimitReader(resp.Body, maxBody))
		return nil, &SourceError{fmt.Sprintf("%s回應 %d", name, resp.StatusCode)}
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxBody))
	if err != nil {
		return nil, &SourceError{name + "的回應沒有讀完"}
	}
	return body, nil
}

type cnyesList struct {
	Items struct {
		Data []struct {
			NewsID    int64           `json:"newsId"`
			Title     string          `json:"title"`
			Summary   string          `json:"summary"`
			PublishAt int64           `json:"publishAt"`
			Stock     json.RawMessage `json:"stock"`
			Market    json.RawMessage `json:"market"`
		} `json:"data"`
	} `json:"items"`
}

// twCode is a Taiwan stock code as the sources write it: 2330, 00878, 00632R.
var twCode = regexp.MustCompile(`^[0-9]{4}[0-9A-Z]{0,2}$`)

// ParseCnyes reads a 鉅亨網 news list. Its market tags name the stocks
// (TWS:2330:STOCK); the stock list carries only codes, US-TSLA among them.
func ParseCnyes(body []byte) ([]Item, error) {
	var list cnyesList
	if err := json.Unmarshal(body, &list); err != nil {
		return nil, &SourceError{"鉅亨網的格式無法解析"}
	}
	var out []Item
	for _, n := range list.Items.Data {
		title := clip(clean(n.Title), maxTitle)
		if n.NewsID <= 0 || title == "" || n.PublishAt <= 0 {
			continue
		}
		var codes []string
		seen := map[string]bool{}
		add := func(code string) {
			if twCode.MatchString(code) && !seen[code] {
				seen[code] = true
				codes = append(codes, code)
			}
		}
		var market []struct {
			Code   string `json:"code"`
			Symbol string `json:"symbol"`
		}
		if json.Unmarshal(n.Market, &market) == nil {
			for _, m := range market {
				if strings.HasPrefix(m.Symbol, "TWS:") || strings.HasPrefix(m.Symbol, "TWG:") {
					add(m.Code)
				}
			}
		}
		var stock []string
		if json.Unmarshal(n.Stock, &stock) == nil {
			for _, code := range stock {
				add(code)
			}
		}
		id := strconv.FormatInt(n.NewsID, 10)
		out = append(out, Item{ExternalID: id, Title: title, Summary: summary(n.Summary, title), URL: CnyesArticle + id,
			Publisher: "鉅亨網", PublishedAt: time.Unix(n.PublishAt, 0), Codes: codes})
	}
	if len(list.Items.Data) > 0 && len(out) == 0 {
		return nil, &SourceError{"鉅亨網的格式無法解析"}
	}
	return out, nil
}

// rssItem is one item. Links gathers every <link>: 紐約時報 also writes an
// empty <atom:link/>, which must not hide the real one.
type rssItem struct {
	Title       string   `xml:"title"`
	Links       []string `xml:"link"`
	PubDate     string   `xml:"pubDate"`
	Date        string   `xml:"date"`
	Description string   `xml:"description"`
	Source      string   `xml:"source"`
}

type rss struct {
	Channel struct {
		Items []rssItem `xml:"item"`
	} `xml:"channel"`
}

// ParseRSS reads a source's RSS. Google 新聞 writes the outlet after the
// headline (「標題 - 媒體」) and in <source>; its descriptions are only links.
// A headline older than KeepDays, from more than a day ahead or without a
// usable date or link is left out.
func ParseRSS(body []byte, src Source, now time.Time) ([]Item, error) {
	var feed rss
	if err := xml.Unmarshal(xmlSafe(body), &feed); err != nil {
		return nil, &SourceError{src.Name + "的格式無法解析"}
	}
	zone := src.Zone
	if zone == nil {
		zone = taipei
	}
	var out []Item
	for _, n := range feed.Channel.Items {
		title := clean(n.Title)
		publisher := src.Name
		if src.Kind == "google" {
			if source := clean(n.Source); source != "" {
				publisher = source
				title = strings.TrimSuffix(title, " - "+source)
			}
		}
		title = clip(title, maxTitle)
		date := n.PubDate
		if strings.TrimSpace(date) == "" {
			date = n.Date
		}
		published, err := parseDate(date, zone)
		link := ""
		for _, l := range n.Links {
			if l = strings.TrimSpace(html.UnescapeString(l)); l != "" {
				link = l
				break
			}
		}
		if title == "" || err != nil || published.Before(now.AddDate(0, 0, -KeepDays)) || published.After(now.Add(24*time.Hour)) ||
			!(strings.HasPrefix(link, "https://") || strings.HasPrefix(link, "http://")) || len(link) > maxURL {
			continue
		}
		item := Item{ExternalID: "link:" + link, Title: title, URL: link, Publisher: clip(publisher, 60), PublishedAt: published}
		if src.Kind != "google" {
			item.Summary = summary(n.Description, title)
		}
		out = append(out, item)
	}
	if len(feed.Channel.Items) > 0 && len(out) == 0 && !allOld(feed.Channel.Items, zone, now) {
		return nil, &SourceError{src.Name + "的格式無法解析"}
	}
	return out, nil
}

// xmlSafe drops the characters XML 1.0 does not allow: 自由時報 once wrote a
// backspace into a description (2026-12-21), and encoding/xml then rejects
// the whole feed. Tab, line feed and carriage return stay.
func xmlSafe(body []byte) []byte {
	return bytes.Map(func(r rune) rune {
		if (r < 0x20 && r != '\t' && r != '\n' && r != '\r') || r == 0xFFFE || r == 0xFFFF {
			return -1
		}
		return r
	}, body)
}

// allOld is whether every dated item of a feed is past the days kept: a
// quiet source, not a broken one.
func allOld(items []rssItem, zone *time.Location, now time.Time) bool {
	dated := 0
	for _, n := range items {
		d := n.PubDate
		if strings.TrimSpace(d) == "" {
			d = n.Date
		}
		t, err := parseDate(d, zone)
		if err != nil || t.Year() < 2000 {
			continue
		}
		dated++
		if !t.Before(now.AddDate(0, 0, -KeepDays)) {
			return false
		}
	}
	return dated > 0
}

// merge makes a piece several sources carry one headline: the earliest, with
// the outlets that carried it (「經濟日報 等 2 家」). A 鉅亨網 piece keeps its
// news id, any other the key of its headline.
func merge(items []Item) []Item {
	type group struct {
		item       Item
		publishers []string
		cnyes      string
	}
	groups := map[string]*group{}
	var order []string
	for _, item := range items {
		key := TitleKey(item.Title)
		if key == "" {
			continue
		}
		g := groups[key]
		if g == nil {
			g = &group{item: item}
			groups[key] = g
			order = append(order, key)
		} else if item.PublishedAt.Before(g.item.PublishedAt) {
			codes, summary := g.item.Codes, g.item.Summary
			g.item = item
			if len(g.item.Codes) == 0 {
				g.item.Codes = codes
			}
			if g.item.Summary == "" {
				g.item.Summary = summary
			}
			g.publishers = append([]string{item.Publisher}, g.publishers...)
		} else {
			if len(g.item.Codes) == 0 {
				g.item.Codes = item.Codes
			}
			if g.item.Summary == "" {
				g.item.Summary = item.Summary
			}
		}
		if !contains(g.publishers, item.Publisher) {
			g.publishers = append(g.publishers, item.Publisher)
		}
		if item.Publisher == "鉅亨網" && g.cnyes == "" && !strings.HasPrefix(item.ExternalID, "link:") && !strings.HasPrefix(item.ExternalID, "title:") {
			g.cnyes = item.ExternalID
		}
	}
	out := make([]Item, 0, len(order))
	for _, key := range order {
		g := groups[key]
		g.publishers = unique(g.publishers)
		if len(g.publishers) > 1 {
			g.item.Publisher = clip(fmt.Sprintf("%s 等 %d 家", g.publishers[0], len(g.publishers)), 60)
		} else if len(g.publishers) == 1 {
			g.item.Publisher = g.publishers[0]
		}
		if g.cnyes != "" {
			g.item.ExternalID = g.cnyes
		} else {
			g.item.ExternalID = "title:" + key
		}
		out = append(out, g.item)
	}
	sortNewest(out)
	return out
}

var dateLayouts = []string{time.RFC1123, time.RFC1123Z, "Mon, 2 Jan 2006 15:04:05 MST", "Mon, 2 Jan 2006 15:04:05 -0700",
	"Mon, 02 Jan 2006 15:04 MST", "Mon, 02 Jan 2006 15:04 -0700", time.RFC3339, time.RFC822, time.RFC822Z}

// zoneless are the layouts some sources write without a time zone: 工商時報
// in Taipei's time, Investing.com in UTC (Source.Zone).
var zoneless = []string{"2006-01-02T15:04:05", "2006-01-02 15:04:05"}

func parseDate(s string, zone *time.Location) (time.Time, error) {
	s = strings.TrimSpace(s)
	for _, layout := range dateLayouts {
		if t, err := time.Parse(layout, s); err == nil {
			return t, nil
		}
	}
	for _, layout := range zoneless {
		if t, err := time.ParseInLocation(layout, s, zone); err == nil {
			return t, nil
		}
	}
	return time.Time{}, errors.New("date")
}

// TitleKey is a headline as two outlets carrying the same piece both write
// it: full-width letters and digits as half-width, lower case, without
// spaces, punctuation or symbols.
func TitleKey(title string) string {
	var b strings.Builder
	for _, r := range title {
		if r >= 0xFF01 && r <= 0xFF5E {
			r -= 0xFEE0
		}
		if r == 0x3000 || unicode.IsSpace(r) || unicode.IsPunct(r) || unicode.IsSymbol(r) {
			continue
		}
		b.WriteRune(unicode.ToLower(r))
	}
	return b.String()
}

var tag = regexp.MustCompile(`<[^>]*>`)

// clean makes a source's text plain: entities read, tags and runs of space dropped.
func clean(s string) string {
	s = html.UnescapeString(tag.ReplaceAllString(html.UnescapeString(s), " "))
	return strings.Join(strings.Fields(s), " ")
}

// summary is a source's description as one short line, or nothing when it
// only repeats the headline or is too short to say anything (「內文連結」).
func summary(description, title string) string {
	s := clean(description)
	if len([]rune(s)) < 10 || TitleKey(s) == TitleKey(title) {
		return ""
	}
	return clip(s, maxSummary)
}

func clip(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return strings.TrimSpace(string(r[:n-1])) + "…"
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func unique(list []string) []string {
	var out []string
	for _, s := range list {
		if !contains(out, s) {
			out = append(out, s)
		}
	}
	return out
}

func sortNewest(items []Item) {
	sort.SliceStable(items, func(i, j int) bool { return items[i].PublishedAt.After(items[j].PublishedAt) })
}
