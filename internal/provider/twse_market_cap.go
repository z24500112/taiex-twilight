package provider

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"twstock/internal/store"
)

// TWSEMarketCapURL is the homepage data behind 「總市值(億元)」: the listed
// market cap of the last five trading days, in NTD 100 million. No dated
// history is published, so callers keep each value they see.
const TWSEMarketCapURL = "https://www.twse.com.tw/res/data/zh/home/values.json"

// MarketCapWindow is one homepage snapshot.
type MarketCapWindow struct {
	Anchor string             // the latest trading day, read from the response
	Values map[string]float64 // date → listed market cap, NTD 100 million
	SHA256 string             // of the response bytes
}

// MarketCaps fetches the homepage market cap window. A redirect is a
// failure: the homepage once answered with a 308 loop.
func (o *Official) MarketCaps(ctx context.Context) (MarketCapWindow, error) {
	cooldown := time.Duration(0)
	if o.Store != nil {
		release, e := o.Store.SourceRequest(ctx, TWSEMarketCapURL)
		if e != nil {
			return MarketCapWindow{}, e
		}
		defer func() { release(cooldown) }()
	}
	client := *o.HTTP
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	req, _ := http.NewRequestWithContext(ctx, "GET", TWSEMarketCapURL, nil)
	req.Header.Set("User-Agent", "TWStock-Local/1.0")
	res, e := client.Do(req)
	if e != nil {
		return MarketCapWindow{}, fmt.Errorf("上市總市值連線失敗")
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusTooManyRequests {
		cooldown = store.SourceRetryAfter(res.Header.Get("Retry-After"))
		return MarketCapWindow{}, &store.SourceCooldownError{RetryAfter: cooldown}
	}
	if res.StatusCode != http.StatusOK {
		return MarketCapWindow{}, fmt.Errorf("上市總市值 HTTP %d", res.StatusCode)
	}
	b, e := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	if e != nil {
		return MarketCapWindow{}, e
	}
	return ParseMarketCaps(b)
}

var (
	slashDate   = regexp.MustCompile(`^(\d{2,4})[/-](\d{1,2})[/-](\d{1,2})$`)
	compactDate = regexp.MustCompile(`^\d{7,8}$`)
	monthDay    = regexp.MustCompile(`^(\d{1,2})/(\d{1,2})$`)
)

// fullDate reads 2026-12-04, 115/12/04, 20261204 or 1151204.
func fullDate(v any) (time.Time, error) {
	s := strings.TrimSpace(fmt.Sprint(v))
	if f, ok := v.(float64); ok {
		s = strconv.FormatFloat(f, 'f', -1, 64)
	}
	var y, m, d int
	if g := slashDate.FindStringSubmatch(s); g != nil {
		y, _ = strconv.Atoi(g[1])
		m, _ = strconv.Atoi(g[2])
		d, _ = strconv.Atoi(g[3])
	} else if compactDate.MatchString(s) {
		y, _ = strconv.Atoi(s[:len(s)-4])
		m, _ = strconv.Atoi(s[len(s)-4 : len(s)-2])
		d, _ = strconv.Atoi(s[len(s)-2:])
	} else {
		return time.Time{}, fmt.Errorf("上市總市值日期格式不明：%q", s)
	}
	if y < 1911 {
		y += 1911
	}
	t := time.Date(y, time.Month(m), d, 0, 0, 0, 0, time.UTC)
	if t.Year() != y || int(t.Month()) != m || t.Day() != d {
		return time.Time{}, fmt.Errorf("上市總市值日期無效：%q", s)
	}
	return t, nil
}

// ParseMarketCaps reads the homepage response. Its rows carry only month and
// day, so the year comes from the full dates in the same response
// (trading.day[0][0] and ranking.market[0].DATE, which must agree); a row
// later in the year than that date belongs to the previous year. The newest
// row must be that date.
func ParseMarketCaps(b []byte) (MarketCapWindow, error) {
	var payload struct {
		Market  [][]any `json:"market"`
		Trading struct {
			Day [][]any `json:"day"`
		} `json:"trading"`
		Ranking struct {
			Market []map[string]any `json:"market"`
		} `json:"ranking"`
	}
	d := json.NewDecoder(strings.NewReader(string(b)))
	d.UseNumber()
	if e := d.Decode(&payload); e != nil {
		return MarketCapWindow{}, fmt.Errorf("上市總市值格式錯誤：%w", e)
	}
	if len(payload.Market) == 0 {
		return MarketCapWindow{}, fmt.Errorf("上市總市值沒有資料列")
	}
	var anchors []time.Time
	if len(payload.Trading.Day) > 0 {
		if len(payload.Trading.Day[0]) == 0 {
			return MarketCapWindow{}, fmt.Errorf("上市總市值交易日錨點格式錯誤")
		}
		t, e := fullDate(payload.Trading.Day[0][0])
		if e != nil {
			return MarketCapWindow{}, e
		}
		anchors = append(anchors, t)
	}
	if len(payload.Ranking.Market) > 0 {
		t, e := fullDate(payload.Ranking.Market[0]["DATE"])
		if e != nil {
			return MarketCapWindow{}, e
		}
		anchors = append(anchors, t)
	}
	if len(anchors) == 0 || (len(anchors) == 2 && !anchors[0].Equal(anchors[1])) {
		return MarketCapWindow{}, fmt.Errorf("上市總市值缺少一致的完整日期錨點")
	}
	anchor := anchors[0]
	out := MarketCapWindow{Anchor: anchor.Format("2006-01-02"), Values: map[string]float64{}}
	var newest time.Time
	for _, row := range payload.Market {
		if len(row) != 2 {
			return MarketCapWindow{}, fmt.Errorf("上市總市值資料列格式錯誤")
		}
		label := strings.TrimSpace(fmt.Sprint(row[0]))
		var day time.Time
		if g := monthDay.FindStringSubmatch(label); g != nil {
			m, _ := strconv.Atoi(g[1])
			dd, _ := strconv.Atoi(g[2])
			y := anchor.Year()
			if m > int(anchor.Month()) || (m == int(anchor.Month()) && dd > anchor.Day()) {
				y--
			}
			day = time.Date(y, time.Month(m), dd, 0, 0, 0, 0, time.UTC)
			if int(day.Month()) != m || day.Day() != dd {
				return MarketCapWindow{}, fmt.Errorf("上市總市值日期無效：%q", label)
			}
		} else {
			t, e := fullDate(row[0])
			if e != nil {
				return MarketCapWindow{}, e
			}
			day = t
		}
		text := strings.ReplaceAll(strings.TrimSpace(fmt.Sprint(row[1])), ",", "")
		r, ok := new(big.Rat).SetString(text)
		if !ok || r.Sign() <= 0 || day.After(anchor) {
			return MarketCapWindow{}, fmt.Errorf("上市總市值數值或日期不合理：%v", row)
		}
		key := day.Format("2006-01-02")
		if _, dup := out.Values[key]; dup {
			return MarketCapWindow{}, fmt.Errorf("上市總市值日期重複：%s", key)
		}
		v, _ := r.Float64()
		out.Values[key] = v
		if day.After(newest) {
			newest = day
		}
	}
	if !newest.Equal(anchor) {
		return MarketCapWindow{}, fmt.Errorf("上市總市值最新日期與回應日期不一致")
	}
	sum := sha256.Sum256(b)
	out.SHA256 = hex.EncodeToString(sum[:])
	return out, nil
}
