package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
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
	// Weights are the stocks' percentages of the fund's net assets, which
	// tell which MOPS fund a portfolio is when its name is a short one.
	Weights map[string]float64 `json:"weights"`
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
				Code    string   `json:"code"`
				Qty     *float64 `json:"qty"`
				Weights float64  `json:"weights"`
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
	p := &ETFPortfolio{Issuer: "yuanta", Ticker: ticker, Fund: strings.TrimSpace(page.PCF.Fullname), TradeDate: day.Format(time.DateOnly), NAV: page.PCF.Totalav, Shares: map[string]float64{}, Weights: map[string]float64{}}
	if page.FundWeights != nil {
		for _, s := range page.FundWeights.StockWeights {
			code := strings.TrimSpace(s.Code)
			if s.Qty == nil || *s.Qty < 0 || !domesticSymbol.MatchString(code) {
				continue
			}
			p.Shares[code] += *s.Qty
			p.Weights[code] += s.Weights
		}
	}
	return p, nil
}

// CathayListURL lists 國泰投信's ETFs with the fund codes its portfolio
// takes; CathayStocksURL is the stocks of a fund's portfolio at a trading
// day's close (SearchDate is the day held: 00878 on 2026-09-30 matches MOPS's
// quarter-end percentages exactly). The API states no robots.txt.
const (
	CathayListURL   = "https://cwapi.cathaysite.com.tw/api/ETF/GetETFList"
	CathayStocksURL = "https://cwapi.cathaysite.com.tw/api/ETF/GetETFDetailStockList"
)

// IssuerETF is one of an issuer's ETFs: its code at the issuer and whether
// it holds domestic stocks as the issuer classes it ("" when it does not say).
type IssuerETF struct {
	Code     string
	Domestic *bool
}

// CathayETFs reads 國泰's ETFs by ticker.
func (o *Official) CathayETFs(ctx context.Context) (map[string]IssuerETF, error) {
	body, err := o.issuerGet(ctx, CathayListURL+"?FundType=&Keyword=&CurrentPage=1&PerPageCount=500")
	if err != nil {
		return nil, err
	}
	var page struct {
		Result []struct {
			StockCode   string `json:"stockCode"`
			FundCode    string `json:"fundCode"`
			ETFTypeName string `json:"etfTypeName"`
		} `json:"result"`
	}
	if err = json.Unmarshal(body, &page); err != nil || len(page.Result) == 0 {
		return nil, fmt.Errorf("國泰投信 ETF 清單格式不符")
	}
	out := map[string]IssuerETF{}
	for _, r := range page.Result {
		domestic := r.ETFTypeName == "國內ETF" || r.ETFTypeName == "主動式ETF"
		out[strings.TrimSpace(r.StockCode)] = IssuerETF{Code: strings.TrimSpace(r.FundCode), Domestic: &domestic}
	}
	return out, nil
}

// CathayPortfolio reads the stocks a fund held at day's close.
func (o *Official) CathayPortfolio(ctx context.Context, fundCode string, day time.Time) ([]byte, error) {
	q := url.Values{"FundCode": {fundCode}, "SearchDate": {day.Format(time.DateOnly)}}
	return o.issuerGet(ctx, CathayStocksURL+"?"+q.Encode())
}

// ParseCathayPortfolio reads 國泰's portfolio of ticker at day: the page
// states no date of its own. A portfolio without stocks, or a day before the
// ETF existed ("查無資料"), is nil.
func ParseCathayPortfolio(body []byte, ticker string, day time.Time) (*ETFPortfolio, error) {
	var page struct {
		Result []struct {
			StockCode string `json:"stockCode"`
			Volumn    string `json:"volumn"`
			Weights   string `json:"weights"`
		} `json:"result"`
		Success       *bool  `json:"success"`
		ReturnMessage string `json:"returnMessage"`
	}
	if err := json.Unmarshal(body, &page); err == nil && page.Success != nil && !*page.Success && strings.Contains(page.ReturnMessage, "查無") {
		return nil, nil
	}
	if err := json.Unmarshal(body, &page); err != nil || (page.Success != nil && !*page.Success) {
		return nil, fmt.Errorf("國泰投信投資組合格式不符")
	}
	if len(page.Result) == 0 {
		return nil, nil
	}
	p := &ETFPortfolio{Issuer: "cathay", Ticker: ticker, TradeDate: day.Format(time.DateOnly), Shares: map[string]float64{}, Weights: map[string]float64{}}
	for _, r := range page.Result {
		code := strings.TrimSpace(r.StockCode)
		if !domesticSymbol.MatchString(code) {
			continue
		}
		shares, err := strconv.ParseFloat(strings.ReplaceAll(r.Volumn, ",", ""), 64)
		if err != nil || shares < 0 {
			return nil, fmt.Errorf("國泰投信 %s 股數 %q 無效", code, r.Volumn)
		}
		weight, _ := strconv.ParseFloat(strings.TrimSpace(r.Weights), 64)
		p.Shares[code] += shares
		p.Weights[code] += weight
	}
	return p, nil
}

// CapitalListURL lists 群益投信's ETFs with their fund numbers;
// CapitalPortfolioURL is the portfolio announced on a day (date1), holding
// the previous trading day's close (date2). robots.txt allows all.
const (
	CapitalListURL      = "https://www.capitalfund.com.tw/CFWeb/api/etf/items"
	CapitalPortfolioURL = "https://www.capitalfund.com.tw/CFWeb/api/etf/buyback"
)

// CapitalETFs reads 群益's ETFs by ticker.
func (o *Official) CapitalETFs(ctx context.Context) (map[string]IssuerETF, error) {
	body, err := o.issuerPost(ctx, CapitalListURL, `{}`)
	if err != nil {
		return nil, err
	}
	var page struct {
		Data []struct {
			FundNo  string `json:"fundNo"`
			StockNo string `json:"stockNo"`
		} `json:"data"`
	}
	if err = json.Unmarshal(body, &page); err != nil || len(page.Data) == 0 {
		return nil, fmt.Errorf("群益投信 ETF 清單格式不符")
	}
	out := map[string]IssuerETF{}
	for _, r := range page.Data {
		out[strings.TrimSpace(r.StockNo)] = IssuerETF{Code: strings.TrimSpace(r.FundNo)}
	}
	return out, nil
}

// CapitalPortfolio reads the portfolio a fund announced on day.
func (o *Official) CapitalPortfolio(ctx context.Context, fundNo string, day time.Time) ([]byte, error) {
	body, _ := json.Marshal(map[string]string{"fundId": fundNo, "date": day.Format(time.DateOnly)})
	return o.issuerPost(ctx, CapitalPortfolioURL, string(body))
}

// ParseCapitalPortfolio reads 群益's portfolio of ticker. A portfolio without
// a holding date is nil.
func ParseCapitalPortfolio(body []byte, ticker string) (*ETFPortfolio, error) {
	var page struct {
		Data *struct {
			PCF *struct {
				FundName string  `json:"fundName"`
				Date2    string  `json:"date2"`
				NAV      float64 `json:"nav"`
			} `json:"pcf"`
			Stocks []struct {
				StocNo string   `json:"stocNo"`
				Share  *float64 `json:"share"`
				Weight float64  `json:"weight"`
			} `json:"stocks"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &page); err != nil {
		return nil, fmt.Errorf("群益投信投資組合格式不符")
	}
	if page.Data == nil || page.Data.PCF == nil || page.Data.PCF.Date2 == "" {
		return nil, nil
	}
	day, err := time.Parse(time.DateOnly, page.Data.PCF.Date2)
	if err != nil {
		return nil, fmt.Errorf("群益投信投資組合日期 %q 無效", page.Data.PCF.Date2)
	}
	p := &ETFPortfolio{Issuer: "capital", Ticker: ticker, Fund: strings.TrimSpace(page.Data.PCF.FundName), TradeDate: day.Format(time.DateOnly),
		NAV: page.Data.PCF.NAV, Shares: map[string]float64{}, Weights: map[string]float64{}}
	for _, s := range page.Data.Stocks {
		code := strings.TrimSpace(s.StocNo)
		if s.Share == nil || *s.Share < 0 || !domesticSymbol.MatchString(code) {
			continue
		}
		p.Shares[code] += *s.Share
		p.Weights[code] += s.Weight
	}
	return p, nil
}

func (o *Official) issuerPost(ctx context.Context, address, body string) ([]byte, error) {
	cooldown := time.Duration(0)
	if o.Store != nil {
		release, e := o.Store.SourceRequest(ctx, address)
		if e != nil {
			return nil, e
		}
		defer func() { release(cooldown) }()
	}
	req, _ := http.NewRequestWithContext(ctx, "POST", address, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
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
