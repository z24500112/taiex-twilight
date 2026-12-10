package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"twstock/internal/store"
)

// The ETF issuers' daily portfolios (申購買回清單 / 基金投資組合): every stock
// an ETF holds with its share count, as of a trading day's close. They give
// the ETFs' holdings exactly, where MOPS's quarterly report gives percentages
// of net assets with two decimals.

// YuantaPortfolioURL is 元大投信's daily portfolio of one of its ETFs: a
// portfolio announced on a day holds the previous trading day's close
// (PCF.trandate). Its robots.txt allows all.
const YuantaPortfolioURL = "https://etfapi.yuantaetfs.com/ectranslation/api/bridge"

// ETFPortfolio is an ETF's holdings at the close of TradeDate.
type ETFPortfolio struct {
	Issuer    string             `json:"issuer"`
	Ticker    string             `json:"ticker"`
	Fund      string             `json:"fund"`
	TradeDate string             `json:"trade_date"`
	NAV       float64            `json:"nav"`
	Shares    map[string]float64 `json:"shares"`
}

var domesticSymbol = regexp.MustCompile(`^\d{4,6}[A-Z]?$`)

// YuantaPortfolio reads the portfolio of ticker announced on day.
func (o *Official) YuantaPortfolio(ctx context.Context, ticker string, day time.Time) ([]byte, error) {
	q := url.Values{"APIType": {"ETFAPI"}, "CompanyName": {"YUANTAFUNDS"}, "FuncId": {"PCF/Daily"}, "AppName": {"ETF"},
		"Device": {"3"}, "Platform": {"ETF"}, "DeviceId": {"null"}, "PageName": {"/tradeInfo/pcf/" + ticker},
		"ticker": {ticker}, "date": {day.Format("20060102")}}
	return o.issuerGet(ctx, YuantaPortfolioURL+"?"+q.Encode())
}

func (o *Official) issuerGet(ctx context.Context, address string) ([]byte, error) {
	cooldown := time.Duration(0)
	if o.Store != nil {
		release, e := o.Store.SourceRequest(ctx, address)
		if e != nil {
			return nil, e
		}
		defer func() { release(cooldown) }()
	}
	req, _ := http.NewRequestWithContext(ctx, "GET", address, nil)
	req.Header.Set("User-Agent", "TWStock-Local/1.0")
	res, e := o.HTTP.Do(req)
	if e != nil {
		return nil, fmt.Errorf("投信網站連線失敗")
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusTooManyRequests {
		cooldown = store.SourceRetryAfter(res.Header.Get("Retry-After"))
		return nil, &store.SourceCooldownError{RetryAfter: cooldown}
	}
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("投信網站 HTTP %d", res.StatusCode)
	}
	return io.ReadAll(io.LimitReader(res.Body, 8<<20))
}

// ParseYuantaPortfolio reads 元大's portfolio: the domestic stocks of
// FundWeights.StockWeights with their share counts. A portfolio without a
// trading date (no portfolio that day) is nil without an error.
func ParseYuantaPortfolio(body []byte, ticker string) (*ETFPortfolio, error) {
	var page struct {
		PCF *struct {
			Fullname string  `json:"fullname"`
			Markcd   string  `json:"markcd"`
			Trandate string  `json:"trandate"`
			Totalav  float64 `json:"totalav"`
		} `json:"PCF"`
		FundWeights *struct {
			StockWeights []struct {
				Code string   `json:"code"`
				Qty  *float64 `json:"qty"`
			} `json:"StockWeights"`
		} `json:"FundWeights"`
	}
	if err := json.Unmarshal(body, &page); err != nil {
		return nil, fmt.Errorf("元大投信投資組合格式不符")
	}
	if page.PCF == nil || page.PCF.Trandate == "" {
		return nil, nil
	}
	if page.PCF.Markcd != "" && page.PCF.Markcd != ticker {
		return nil, fmt.Errorf("元大投信投資組合是 %s，不是 %s", page.PCF.Markcd, ticker)
	}
	day, err := time.Parse("20060102", page.PCF.Trandate)
	if err != nil {
		return nil, fmt.Errorf("元大投信投資組合日期 %q 無效", page.PCF.Trandate)
	}
	p := &ETFPortfolio{Issuer: "yuanta", Ticker: ticker, Fund: strings.TrimSpace(page.PCF.Fullname), TradeDate: day.Format(time.DateOnly), NAV: page.PCF.Totalav, Shares: map[string]float64{}}
	if page.FundWeights != nil {
		for _, s := range page.FundWeights.StockWeights {
			code := strings.TrimSpace(s.Code)
			if s.Qty == nil || *s.Qty < 0 || !domesticSymbol.MatchString(code) {
				continue
			}
			p.Shares[code] += *s.Qty
		}
	}
	return p, nil
}
