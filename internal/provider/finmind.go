package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

type Error struct {
	Kind, Message string
	RetryAfter    time.Duration
}

func (e *Error) Error() string { return e.Message }

// QuotaWait includes local admission limits. Only Kind=quota is an actual
// upstream rejection and may start the shared source cooldown.
func (e *Error) QuotaWait() bool {
	switch e.Kind {
	case "quota", "background_budget", "total_budget", "source_cooldown":
		return true
	}
	return false
}

func RetryAfter(value string, now time.Time) time.Duration {
	if seconds, err := strconv.ParseInt(strings.TrimSpace(value), 10, 64); err == nil && seconds >= 0 && seconds <= 7*86400 {
		return max(time.Second, time.Duration(seconds)*time.Second)
	}
	if at, err := http.ParseTime(value); err == nil && at.After(now) {
		return at.Sub(now)
	}
	return time.Hour
}

type Client struct {
	HTTP          *http.Client
	BaseURL       string
	Token         string
	Before        func(context.Context) error
	ProfileNotice string
}

func New(token string) *Client {
	base := os.Getenv("FINMIND_BASE_URL")
	if base == "" {
		base = "https://api.finmindtrade.com/api/v4/data"
	}
	return &Client{HTTP: &http.Client{Timeout: 90 * time.Second}, BaseURL: base, Token: token}
}
func (c *Client) Fetch(ctx context.Context, dataset, symbol, start, end string) ([]map[string]any, error) {
	q := url.Values{"dataset": {dataset}}
	if symbol != "" {
		q.Set("data_id", symbol)
	}
	if start != "" {
		q.Set("start_date", start)
	}
	if end != "" {
		q.Set("end_date", end)
	}
	return c.Request(ctx, "data", q)
}
func (c *Client) Dataset(ctx context.Context, d Dataset, symbol, start, end, broker string) ([]map[string]any, error) {
	q, e := d.Query(symbol, start, end, broker)
	if e != nil {
		return nil, e
	}
	return c.Request(ctx, d.Endpoint, q)
}
func (c *Client) Request(ctx context.Context, endpoint string, q url.Values) ([]map[string]any, error) {
	if c.Before != nil {
		if e := c.Before(ctx); e != nil {
			return nil, e
		}
	}
	base := c.BaseURL
	if endpoint != "data" {
		base = strings.TrimSuffix(base, "/data") + "/" + endpoint
	}
	req, e := http.NewRequestWithContext(ctx, "GET", base+"?"+q.Encode(), nil)
	if e != nil {
		return nil, e
	}
	if c.Token != "" {
		req.Header.Set("Authorization", "Bearer "+c.Token)
	}
	req.Header.Set("User-Agent", "TWStock-Local/1.0")
	res, e := c.HTTP.Do(req)
	if e != nil {
		return nil, &Error{Kind: "network", Message: "資料來源連線失敗，將自動重試", RetryAfter: time.Minute}
	}
	defer res.Body.Close()
	// A rate-limiting proxy may return HTML instead of the provider JSON body.
	if res.StatusCode == http.StatusTooManyRequests {
		return nil, &Error{"quota", "來源額度已用完，等待預計重試時間", RetryAfter(res.Header.Get("Retry-After"), time.Now())}
	}
	b, e := io.ReadAll(io.LimitReader(res.Body, 64<<20))
	if e != nil {
		return nil, e
	}
	var body struct {
		Status        int              `json:"status"`
		Msg           string           `json:"msg"`
		Data          []map[string]any `json:"data"`
		Detail        any              `json:"detail"`
		ProfileNotice any              `json:"profile_notice"`
	}
	if e = json.Unmarshal(b, &body); e != nil {
		return nil, &Error{Kind: "format", Message: "資料來源回傳格式異常", RetryAfter: time.Minute}
	}
	code := body.Status
	if code == 0 {
		code = res.StatusCode
	}
	if code != 200 || res.StatusCode >= 400 {
		msg := strings.ToLower(body.Msg + " " + fmt.Sprint(body.Detail))
		switch {
		case code == 429 || (code == 402 && strings.Contains(msg, "upper limit")):
			return nil, &Error{"quota", "來源額度已用完，等待預計重試時間", RetryAfter(res.Header.Get("Retry-After"), time.Now())}
		case code == 401 || strings.Contains(msg, "invalid token") || strings.Contains(msg, "token expired"):
			return nil, &Error{"auth", "FinMind 金鑰無效或已過期", 0}
		case code == 403 && (strings.Contains(msg, "profile") || strings.Contains(msg, "姓名") || strings.Contains(msg, "電話") || strings.Contains(msg, "address")):
			return nil, &Error{"profile_required", "請至 FinMind 會員中心補齊姓名、電話及地址，才能使用即時資料", 0}
		case code == 403 || code == 402:
			return nil, &Error{"subscription", "此資料集需要更高的 FinMind 訂閱權限", 0}
		case IsPermissionMessage(msg):
			return nil, &Error{"subscription", "此資料集需要更高的 FinMind 訂閱權限", 0}
		case code == 400 || code == 422:
			return nil, &Error{"parameters", "FinMind 查詢參數或端點不符官方規格", 0}
		default:
			return nil, &Error{"upstream", fmt.Sprintf("FinMind 回傳錯誤（%d）", code), time.Minute}
		}
	}
	c.ProfileNotice = ""
	if body.ProfileNotice != nil {
		c.ProfileNotice = "請於 2027-01-31 前至 FinMind 會員中心補齊姓名、電話與地址"
	}
	if body.Data == nil {
		body.Data = []map[string]any{}
	}
	return body.Data, nil
}
func (c *Client) Usage(ctx context.Context) (map[string]any, error) {
	if c.Token == "" {
		return map[string]any{"mode": "anonymous", "message": "未設定金鑰，使用匿名免費資料"}, nil
	}
	if c.Before != nil {
		if e := c.Before(ctx); e != nil {
			return nil, e
		}
	}
	base := os.Getenv("FINMIND_USAGE_URL")
	if base == "" {
		base = "https://api.web.finmindtrade.com/v2/user_info"
	}
	req, _ := http.NewRequestWithContext(ctx, "GET", base, nil)
	req.Header.Set("Authorization", "Bearer "+c.Token)
	r, e := c.HTTP.Do(req)
	if e != nil {
		return nil, fmt.Errorf("用量查詢連線失敗")
	}
	defer r.Body.Close()
	if r.StatusCode != 200 {
		return nil, fmt.Errorf("金鑰驗證失敗（%d）", r.StatusCode)
	}
	var v map[string]any
	if e = json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&v); e != nil {
		return nil, e
	}
	return map[string]any{"used": v["user_count"], "limit": v["api_request_limit"]}, nil
}
func S(m map[string]any, k string) string {
	v := m[k]
	if v == nil {
		return ""
	}
	return fmt.Sprint(v)
}
func N(m map[string]any, k string) *float64 {
	v, ok := m[k]
	if !ok || v == nil {
		return nil
	}
	var f float64
	switch x := v.(type) {
	case float64:
		f = x
	case json.Number:
		f, _ = x.Float64()
	case string:
		s := strings.ReplaceAll(strings.TrimSpace(x), ",", "")
		if s == "" || s == "--" || s == "---" {
			return nil
		}
		var e error
		f, e = strconv.ParseFloat(s, 64)
		if e != nil {
			return nil
		}
	default:
		return nil
	}
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return nil
	}
	return &f
}
func I(m map[string]any, k string) *int64 {
	v := N(m, k)
	if v == nil {
		return nil
	}
	x := int64(*v)
	return &x
}
