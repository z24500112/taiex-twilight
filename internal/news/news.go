// Package news reads the headlines 盤後總覽 lists above 市場觀察 (user,
// 2026-12-20): 投顧新聞 (台股) from Google 新聞's search for 投顧 and 鉅亨網's
// Taiwan market news, and 國際新聞 (全世界) from 鉅亨網's world and US market
// news and Google 新聞's world section. Only a headline, the short summary
// 鉅亨網 gives and the link are kept; the article stays at its source.
package news

import (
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
	Advisor      = "advisor"       // 投顧觀點: Google 新聞「投顧 台股」
	TW           = "tw"            // 台股要聞: 鉅亨網 台股盤勢、台股新聞
	WorldFinance = "world_finance" // 國際財經: 鉅亨網 國際政經、美股雷達
	World        = "world"         // 國際要聞: Google 新聞「國際」
)

// Feeds in the order they are read.
var Feeds = []string{Advisor, TW, WorldFinance, World}

// The sources; tests replace them.
var (
	CnyesList    = "https://api.cnyes.com/media/api/v1/newslist/category/"
	CnyesArticle = "https://news.cnyes.com/news/id/"
	GoogleSearch = "https://news.google.com/rss/search?q=" + url.QueryEscape("投顧 台股 when:7d") + "&hl=zh-TW&gl=TW&ceid=TW:zh-Hant"
	GoogleWorld  = "https://news.google.com/rss/headlines/section/topic/WORLD?hl=zh-TW&gl=TW&ceid=TW:zh-Hant"
)

// cnyesCategories are 鉅亨網's categories behind each of its feeds.
var cnyesCategories = map[string][]string{
	TW:           {"tw_quo", "tw_stock"},
	WorldFinance: {"wd_macro", "us_stock"},
}

// AdvisorDays is how far back 投顧觀點 goes: the search also finds older pieces.
const AdvisorDays = 7

const (
	maxBody    = 4 << 20
	maxTitle   = 200
	maxSummary = 200
	maxURL     = 2000
	userAgent  = "TWStock-Local/1.0"
)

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

// Fetch reads one feed.
func Fetch(ctx context.Context, client *http.Client, feed string, now time.Time) ([]Item, error) {
	switch feed {
	case TW, WorldFinance:
		var all []Item
		seen := map[string]bool{}
		for _, category := range cnyesCategories[feed] {
			body, err := get(ctx, client, CnyesList+category+"?limit=30", "鉅亨網")
			if err != nil {
				return nil, err
			}
			items, err := ParseCnyes(body)
			if err != nil {
				return nil, err
			}
			for _, item := range items {
				if !seen[item.ExternalID] {
					seen[item.ExternalID] = true
					all = append(all, item)
				}
			}
		}
		sortNewest(all)
		return all, nil
	case Advisor, World:
		source := GoogleSearch
		if feed == World {
			source = GoogleWorld
		}
		body, err := get(ctx, client, source, "Google 新聞")
		if err != nil {
			return nil, err
		}
		items, err := ParseGoogle(body)
		if err != nil {
			return nil, err
		}
		if feed == Advisor {
			kept := items[:0]
			for _, item := range items {
				if now.Sub(item.PublishedAt) <= AdvisorDays*24*time.Hour {
					kept = append(kept, item)
				}
			}
			items = kept
		}
		return items, nil
	}
	return nil, fmt.Errorf("沒有這個新聞來源：%s", feed)
}

// SourceError is a failed read, said shortly enough for the page.
type SourceError struct{ Text string }

func (e *SourceError) Error() string { return e.Text }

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
		out = append(out, Item{ExternalID: id, Title: title, Summary: clip(clean(n.Summary), maxSummary), URL: CnyesArticle + id,
			Publisher: "鉅亨網", PublishedAt: time.Unix(n.PublishAt, 0), Codes: codes})
	}
	if len(list.Items.Data) > 0 && len(out) == 0 {
		return nil, &SourceError{"鉅亨網的格式無法解析"}
	}
	return out, nil
}

type rss struct {
	Channel struct {
		Items []struct {
			Title   string `xml:"title"`
			Link    string `xml:"link"`
			PubDate string `xml:"pubDate"`
			Source  string `xml:"source"`
		} `xml:"item"`
	} `xml:"channel"`
}

// ParseGoogle reads a Google 新聞 feed. A piece carried by several outlets
// comes once per outlet: they become one headline, the earliest, with the
// outlets that carried it.
func ParseGoogle(body []byte) ([]Item, error) {
	var feed rss
	if err := xml.Unmarshal(body, &feed); err != nil {
		return nil, &SourceError{"Google 新聞的格式無法解析"}
	}
	type group struct {
		item       Item
		publishers []string
	}
	groups := map[string]*group{}
	var order []string
	for _, n := range feed.Channel.Items {
		source := clean(n.Source)
		title := clean(n.Title)
		if source != "" {
			title = strings.TrimSuffix(title, " - "+source)
		}
		title = clip(title, maxTitle)
		published, err := parseDate(n.PubDate)
		link := strings.TrimSpace(n.Link)
		if title == "" || err != nil || !strings.HasPrefix(link, "https://") || len(link) > maxURL {
			continue
		}
		key := TitleKey(title)
		if key == "" {
			continue
		}
		g := groups[key]
		if g == nil {
			g = &group{item: Item{ExternalID: "title:" + key, Title: title, URL: link, PublishedAt: published}}
			groups[key] = g
			order = append(order, key)
		} else if published.Before(g.item.PublishedAt) {
			g.item.Title, g.item.URL, g.item.PublishedAt = title, link, published
			if source != "" {
				g.publishers = append([]string{source}, g.publishers...)
				source = ""
			}
		}
		if source != "" && !contains(g.publishers, source) {
			g.publishers = append(g.publishers, source)
		}
	}
	if len(feed.Channel.Items) > 0 && len(order) == 0 {
		return nil, &SourceError{"Google 新聞的格式無法解析"}
	}
	out := make([]Item, 0, len(order))
	for _, key := range order {
		g := groups[key]
		g.publishers = unique(g.publishers)
		switch len(g.publishers) {
		case 0:
		case 1:
			g.item.Publisher = g.publishers[0]
		default:
			g.item.Publisher = fmt.Sprintf("%s 等 %d 家", g.publishers[0], len(g.publishers))
		}
		g.item.Publisher = clip(g.item.Publisher, 60)
		out = append(out, g.item)
	}
	sortNewest(out)
	return out, nil
}

func parseDate(s string) (time.Time, error) {
	s = strings.TrimSpace(s)
	for _, layout := range []string{time.RFC1123, time.RFC1123Z, time.RFC822, time.RFC822Z} {
		if t, err := time.Parse(layout, s); err == nil {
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
