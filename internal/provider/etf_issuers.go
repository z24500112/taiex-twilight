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

// The other issuers' portfolios (found 2026-12-10). 大華銀 and 統一-style
// ones answer the portfolio announced on a day (the previous trading day's
// close); 復華 and 野村 the portfolio held at the day's close.
const (
	UOBPortfolioURL    = "https://www.uobam.com.tw/json/reply/WebSitePcfRequest"
	FuhwaPortfolioURL  = "https://www.fhtrust.com.tw/api/assets"
	FuhwaListURL       = "https://www.fhtrust.com.tw/ETF/etf_list"
	NomuraPortfolioURL = "https://www.nomurafunds.com.tw/API/ETFAPI/api/Fund/GetFundAssets"
)

const UOBListURL = "https://www.uobam.com.tw/json/reply/WebSiteStockListRequest"

// UOBETFs reads 大華銀's ETFs by ticker from its fund list.
func (o *Official) UOBETFs(ctx context.Context) (map[string]IssuerETF, error) {
	body, err := o.issuerGet(ctx, UOBListURL)
	if err != nil {
		return nil, err
	}
	return ParseUOBETFs(body)
}

// ParseUOBETFs reads 大華銀's fund list: groups of funds, an ETF's with its
// ticker in etf002.
func ParseUOBETFs(body []byte) (map[string]IssuerETF, error) {
	var page struct {
		ResultP []struct {
			Result []struct {
				FundID string `json:"fundID"`
				ETF    string `json:"etf002"`
			} `json:"result"`
		} `json:"resultP"`
	}
	if err := json.Unmarshal(body, &page); err != nil {
		return nil, fmt.Errorf("大華銀投信基金清單格式不符")
	}
	out := map[string]IssuerETF{}
	for _, g := range page.ResultP {
		for _, f := range g.Result {
			if t := strings.TrimSpace(f.ETF); t != "" && f.FundID != "" {
				out[t] = IssuerETF{Code: f.FundID}
			}
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("大華銀投信基金清單沒有 ETF")
	}
	return out, nil
}

func number(s string) (float64, error) {
	return strconv.ParseFloat(strings.TrimSpace(strings.TrimSuffix(strings.ReplaceAll(s, ",", ""), "%")), 64)
}

// UOBPortfolio reads 大華銀's portfolio of a fund announced on day.
func (o *Official) UOBPortfolio(ctx context.Context, fundID string, day time.Time) ([]byte, error) {
	return o.issuerGet(ctx, UOBPortfolioURL+"?fundID="+url.QueryEscape(fundID)+"&pcfDate="+day.Format("2006/01/02"))
}

var uobDate = regexp.MustCompile(`/Date\((\d+)`)

// ParseUOBPortfolio reads 大華銀's portfolio: datadate is the holdings' day.
func ParseUOBPortfolio(body []byte, ticker string) (*ETFPortfolio, error) {
	var page struct {
		ETF      string `json:"etf002"`
		DataDate string `json:"datadate"`
		Result   []struct {
			Kind   string  `json:"kind"`
			Code   string  `json:"code"`
			Qty    string  `json:"qty"`
			Weight float64 `json:"weight"`
		} `json:"result"`
	}
	if err := json.Unmarshal(body, &page); err != nil {
		return nil, fmt.Errorf("大華銀投信投資組合格式不符")
	}
	m := uobDate.FindStringSubmatch(page.DataDate)
	if m == nil || len(page.Result) == 0 {
		return nil, nil
	}
	if page.ETF != "" && page.ETF != ticker {
		return nil, fmt.Errorf("大華銀投信投資組合是 %s，不是 %s", page.ETF, ticker)
	}
	ms, _ := strconv.ParseInt(m[1], 10, 64)
	day := time.UnixMilli(ms).In(time.FixedZone("Asia/Taipei", 8*3600))
	p := &ETFPortfolio{Issuer: "uob", Ticker: ticker, TradeDate: day.Format(time.DateOnly), Shares: map[string]float64{}, Weights: map[string]float64{}}
	for _, r := range page.Result {
		code := strings.TrimSpace(r.Code)
		if r.Kind != "stock" || !domesticSymbol.MatchString(code) {
			continue
		}
		shares, err := number(r.Qty)
		if err != nil || shares < 0 {
			return nil, fmt.Errorf("大華銀投信 %s 股數 %q 無效", code, r.Qty)
		}
		p.Shares[code] += shares
		p.Weights[code] += r.Weight
	}
	return p, nil
}

var fuhwaRow = regexp.MustCompile(`>\s*(00\d{2,4}[A-Z]?)\s*<|etf_detail/(ETF\d+)#nav`)

// FuhwaETFs reads 復華's ETFs by ticker from its list page, where each row's
// ticker comes before its link to the fund.
func (o *Official) FuhwaETFs(ctx context.Context) (map[string]IssuerETF, error) {
	body, err := o.issuerGet(ctx, FuhwaListURL)
	if err != nil {
		return nil, err
	}
	return ParseFuhwaETFs(body)
}

// ParseFuhwaETFs reads 復華's list page.
func ParseFuhwaETFs(body []byte) (map[string]IssuerETF, error) {
	out := map[string]IssuerETF{}
	ticker := ""
	for _, m := range fuhwaRow.FindAllStringSubmatch(string(body), -1) {
		if m[1] != "" {
			ticker = m[1]
		} else if ticker != "" {
			out[ticker] = IssuerETF{Code: m[2]}
			ticker = ""
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("復華投信 ETF 清單格式不符")
	}
	return out, nil
}

// FuhwaPortfolio reads the portfolio a fund held at day's close.
func (o *Official) FuhwaPortfolio(ctx context.Context, fundID string, day time.Time) ([]byte, error) {
	return o.issuerGet(ctx, FuhwaPortfolioURL+"?fundID="+url.QueryEscape(fundID)+"&qDate="+day.Format("2006/01/02"))
}

// ParseFuhwaPortfolio reads 復華's portfolio; a day without one (a
// holiday) is nil.
func ParseFuhwaPortfolio(body []byte, ticker string) (*ETFPortfolio, error) {
	var page struct {
		Result []struct {
			ETF    string `json:"etf002"`
			DDate  string `json:"dDate"`
			Detail []struct {
				Ftype   string `json:"ftype"`
				StockID string `json:"stockid"`
				QShare  string `json:"qshare"`
				Rate    string `json:"prate_addaccint"`
			} `json:"detail"`
		} `json:"result"`
	}
	if err := json.Unmarshal(body, &page); err != nil {
		return nil, fmt.Errorf("復華投信投資組合格式不符")
	}
	if len(page.Result) == 0 || page.Result[0].DDate == "" || len(page.Result[0].Detail) == 0 {
		return nil, nil
	}
	r := page.Result[0]
	if r.ETF != "" && r.ETF != ticker {
		return nil, fmt.Errorf("復華投信投資組合是 %s，不是 %s", r.ETF, ticker)
	}
	day, err := time.Parse("2006/01/02", r.DDate)
	if err != nil {
		return nil, fmt.Errorf("復華投信投資組合日期 %q 無效", r.DDate)
	}
	p := &ETFPortfolio{Issuer: "fuhwa", Ticker: ticker, TradeDate: day.Format(time.DateOnly), Shares: map[string]float64{}, Weights: map[string]float64{}}
	for _, d := range r.Detail {
		code := strings.TrimSpace(d.StockID)
		if d.Ftype != "股票" || !domesticSymbol.MatchString(code) {
			continue
		}
		shares, err := number(d.QShare)
		if err != nil || shares < 0 {
			return nil, fmt.Errorf("復華投信 %s 股數 %q 無效", code, d.QShare)
		}
		weight, _ := number(d.Rate)
		p.Shares[code] += shares
		p.Weights[code] += weight
	}
	return p, nil
}

// NomuraPortfolio reads the portfolio an ETF (by ticker) held at day's close.
func (o *Official) NomuraPortfolio(ctx context.Context, ticker string, day time.Time) ([]byte, error) {
	body, _ := json.Marshal(map[string]string{"FundID": ticker, "SearchDate": day.Format(time.DateOnly)})
	return o.issuerPost(ctx, NomuraPortfolioURL, string(body))
}

// ParseNomuraPortfolio reads 野村's portfolio: the 股票 table's rows are
// [code, name, shares, weight]. A day it has none for (StatusCode not 0, its
// history reaches about two years back) is nil.
func ParseNomuraPortfolio(body []byte, ticker string) (*ETFPortfolio, error) {
	var page struct {
		StatusCode int `json:"StatusCode"`
		Entries    *struct {
			FundID string `json:"FundID"`
			Data   *struct {
				FundAsset *struct {
					NavDate string `json:"NavDate"`
				} `json:"FundAsset"`
				Table []struct {
					TableTitle string     `json:"TableTitle"`
					Rows       [][]string `json:"Rows"`
				} `json:"Table"`
			} `json:"Data"`
		} `json:"Entries"`
	}
	if err := json.Unmarshal(body, &page); err != nil {
		return nil, fmt.Errorf("野村投信投資組合格式不符")
	}
	if page.StatusCode != 0 || page.Entries == nil || page.Entries.Data == nil || page.Entries.Data.FundAsset == nil {
		return nil, nil
	}
	day, err := time.Parse("2006/01/02", page.Entries.Data.FundAsset.NavDate)
	if err != nil {
		return nil, fmt.Errorf("野村投信投資組合日期 %q 無效", page.Entries.Data.FundAsset.NavDate)
	}
	p := &ETFPortfolio{Issuer: "nomura", Ticker: ticker, TradeDate: day.Format(time.DateOnly), Shares: map[string]float64{}, Weights: map[string]float64{}}
	for _, t := range page.Entries.Data.Table {
		if strings.TrimSpace(t.TableTitle) != "股票" {
			continue
		}
		for _, r := range t.Rows {
			if len(r) < 4 || !domesticSymbol.MatchString(strings.TrimSpace(r[0])) {
				continue
			}
			shares, err := number(r[2])
			if err != nil || shares < 0 {
				return nil, fmt.Errorf("野村投信 %s 股數 %q 無效", r[0], r[2])
			}
			weight, _ := number(r[3])
			p.Shares[strings.TrimSpace(r[0])] += shares
			p.Weights[strings.TrimSpace(r[0])] += weight
		}
	}
	return p, nil
}
