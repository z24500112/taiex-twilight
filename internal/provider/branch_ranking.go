package provider

import (
	"context"
	"fmt"
	"golang.org/x/net/html"
	"golang.org/x/text/encoding/traditionalchinese"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"twstock/internal/store"
)

type BrokerShares struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Buy  int64  `json:"buy"`
	Sell int64  `json:"sell"`
}

func HistoricalBrokerRanking(ctx context.Context, s *store.Store, symbol, day string) ([]BrokerShares, string, error) {
	dt, err := time.Parse("2006-01-02", day)
	if err != nil {
		return nil, "", err
	}
	query := url.Values{"a": {symbol}, "e": {dt.Format("2006-1-2")}, "f": {dt.Format("2006-1-2")}}
	address := "https://fubon-ebrokerdj.fbs.com.tw/z/zc/zco/zco.djhtm?" + query.Encode()
	release, err := s.SourceRequest(ctx, address)
	if err != nil {
		return nil, address, err
	}
	var cooldown time.Duration
	defer func() { release(cooldown) }()
	req, err := http.NewRequestWithContext(ctx, "GET", address, nil)
	if err != nil {
		return nil, address, err
	}
	req.Header.Set("User-Agent", "TWStock-Local/1.0")
	res, err := (&http.Client{Timeout: 15 * time.Second}).Do(req)
	if err != nil {
		return nil, address, &Error{Kind: "network", Message: "券商歷史分點連線失敗", RetryAfter: time.Minute}
	}
	defer res.Body.Close()
	if res.StatusCode == 429 {
		cooldown = store.SourceRetryAfter(res.Header.Get("Retry-After"))
		return nil, address, &store.SourceCooldownError{RetryAfter: cooldown}
	}
	if res.StatusCode != 200 {
		return nil, address, fmt.Errorf("歷史分點 HTTP %d", res.StatusCode)
	}
	const limit = 4 << 20
	raw, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil || len(raw) > limit {
		return nil, address, fmt.Errorf("歷史分點頁面讀取失敗")
	}
	decoded, err := traditionalchinese.Big5.NewDecoder().Bytes(raw)
	if err != nil {
		return nil, address, err
	}
	rows, err := parseBrokerRanking(string(decoded), symbol, dt)
	return rows, address, err
}

var branchCode = regexp.MustCompile(`^[0-9A-Za-z]{4}$`)

func pageBrokerID(encoded string) string {
	if len(encoded) == 16 {
		var b strings.Builder
		for i := 0; i < 16; i += 4 {
			n, e := strconv.ParseUint(encoded[i:i+4], 16, 16)
			if e != nil || n > 127 {
				return ""
			}
			b.WriteByte(byte(n))
		}
		encoded = b.String()
	}
	if !branchCode.MatchString(encoded) {
		return ""
	}
	return encoded
}

func cellLabel(n *html.Node) string {
	var text strings.Builder
	for v := range n.Descendants() {
		if v.Type == html.TextNode {
			text.WriteString(v.Data)
		}
	}
	return strings.Join(strings.Fields(text.String()), "")
}
func parseBrokerRanking(page, symbol string, dt time.Time) ([]BrokerShares, error) {
	root, err := html.Parse(strings.NewReader(page))
	if err != nil {
		return nil, err
	}
	verifiedHeader := false
	brokers := map[string]BrokerShares{}
	for n := range root.Descendants() {
		if n.Type != html.ElementNode || n.Data != "tr" {
			continue
		}
		var cells []*html.Node
		for child := n.FirstChild; child != nil; child = child.NextSibling {
			if child.Data == "td" {
				cells = append(cells, child)
			}
		}
		if len(cells) == 1 {
			label := cellLabel(cells[0])
			if strings.Contains(label, "("+symbol+")券商分點-進出明細") && strings.Contains(label, "單位：張") && strings.HasSuffix(label, "最後更新日："+dt.Format("2006/01/02")) {
				verifiedHeader = true
			}
		}
		if len(cells) != 10 {
			continue
		}
		for _, k := range []int{0, 5} {
			var link *url.URL
			for a := range cells[k].Descendants() {
				if a.Data != "a" {
					continue
				}
				for _, attr := range a.Attr {
					if attr.Key == "href" {
						u, e := url.Parse(attr.Val)
						if e == nil && strings.HasSuffix(u.Path, "/zco0/zco0.djhtm") {
							link = u
						}
					}
				}
			}
			name := cellLabel(cells[k])
			if link == nil {
				if name != "" && verifiedHeader && name != "買超券商" && name != "賣超券商" {
					return nil, fmt.Errorf("無法核對券商代號")
				}
				continue
			}
			id := pageBrokerID(link.Query().Get("b"))
			if link.Query().Get("a") != symbol || id == "" || name == "" {
				return nil, fmt.Errorf("歷史分點代號不符")
			}
			lots := func(col int) (int64, error) {
				return strconv.ParseInt(strings.ReplaceAll(cellLabel(cells[col]), ",", ""), 10, 32)
			}
			buy, e := lots(k + 1)
			if e != nil {
				return nil, e
			}
			sell, e := lots(k + 2)
			if e != nil {
				return nil, e
			}
			if buy < 0 || sell < 0 {
				return nil, fmt.Errorf("歷史分點數量異常")
			}
			if _, dup := brokers[id]; dup {
				return nil, fmt.Errorf("歷史分點重複")
			}
			brokers[id] = BrokerShares{id, name, buy * 1000, sell * 1000}
		}
	}
	if !verifiedHeader || len(brokers) == 0 {
		return nil, fmt.Errorf("無相符代號及日期的歷史分點日報")
	}
	rows := make([]BrokerShares, 0, len(brokers))
	for _, b := range brokers {
		rows = append(rows, b)
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].ID < rows[j].ID })
	return rows, nil
}
