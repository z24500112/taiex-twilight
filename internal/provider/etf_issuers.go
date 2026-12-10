package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/http/cookiejar"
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
	return o.issuerRequest(ctx, "GET", address, "", "", nil)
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
	return o.issuerRequest(ctx, "POST", address, "application/json", body, nil)
}

// issuerForm posts a form.
func (o *Official) issuerForm(ctx context.Context, address string, form url.Values) ([]byte, error) {
	return o.issuerRequest(ctx, "POST", address, "application/x-www-form-urlencoded", form.Encode(), nil)
}

// issuerRequest makes one request in the source's slot. A jar keeps the
// cookies a site sets (統一 answers a first request with a cookie and a 307
// to the same address; 兆豐's form keeps a session).
func (o *Official) issuerRequest(ctx context.Context, method, address, contentType, body string, jar http.CookieJar) ([]byte, error) {
	cooldown := time.Duration(0)
	if o.Store != nil {
		release, e := o.Store.SourceRequest(ctx, address)
		if e != nil {
			return nil, e
		}
		defer func() { release(cooldown) }()
	}
	client := o.HTTP
	if jar != nil || client.Transport == nil {
		c := *o.HTTP
		if jar != nil {
			c.Jar = jar
		}
		if c.Transport == nil {
			c.Transport = issuerTransport()
		}
		client = &c
	}
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, _ := http.NewRequestWithContext(ctx, method, address, reader)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	req.Header.Set("User-Agent", "TWStock-Local/1.0")
	res, e := client.Do(req)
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

// 凱基, 統一 and 永豐 answer the portfolio announced on a day (the previous
// trading day's close).
const (
	KGIListURL         = "https://www.kgifund.com.tw/Fund/RedemptionList"
	KGIPortfolioURL    = "https://www.kgifund.com.tw/Fund/RedemptionVC"
	EzmoneyListURL     = "https://www.ezmoney.com.tw/ETF/Transaction/PCF"
	EzmoneyPortfolio   = "https://www.ezmoney.com.tw/ETF/Transaction/GetPCF"
	SinopacPortfolioAt = "https://sitc.sinopac.com/SinopacEtfs/Etfs/Pcf/"
)

var (
	tableRow   = regexp.MustCompile(`(?is)<tr[^>]*>(.*?)</tr>`)
	tableCell  = regexp.MustCompile(`(?is)<td[^>]*>(.*?)</td>`)
	anyTag     = regexp.MustCompile(`(?s)<[^>]+>`)
	kgiFund    = regexp.MustCompile(`data-val="(J\d+)"[^>]*data-shortname="([^"]+)"`)
	kgiTicker  = regexp.MustCompile(`\((00\d{2,4}[A-Z]?)\)`)
	kgiDay     = regexp.MustCompile(`\((\d{4}/\d{2}/\d{2})\)`)
	ezFunds    = regexp.MustCompile(`DataFundList"\s+data-content="([^"]*)"`)
	sinopacDay = regexp.MustCompile(`資料日期：\s*(\d{4}/\d{2}/\d{2})`)
	sinopacETF = regexp.MustCompile(`代碼：\s*(00\d{2,4}[A-Z]?)`)

	kgiStocks     = regexp.MustCompile(`>股票</h4>`)
	sinopacStocks = regexp.MustCompile(`>股票</div>`)
	taishinStocks = regexp.MustCompile(`</svg>\s*股票\s*</div>`)
	taishinDay    = regexp.MustCompile(`(\d{4}/\d{1,2}/\d{1,2})\s*每基數`)
	taishinETF    = regexp.MustCompile(`id="ETF_ID"[^>]*value="([^"]*)"`)
)

// shareTable reads the first table after anchor in a page: rows of code,
// name, shares and weight (a percentage, with or without its sign). A page without the anchor has no stocks.
func shareTable(page string, anchor *regexp.Regexp, issuer string) (map[string]float64, map[string]float64, error) {
	shares, weights := map[string]float64{}, map[string]float64{}
	at := anchor.FindStringIndex(page)
	if at == nil {
		return shares, weights, nil
	}
	rest := page[at[0]:]
	j := strings.Index(rest, "</table>")
	if j < 0 {
		return nil, nil, fmt.Errorf("%s股票表格格式不符", issuer)
	}
	for _, row := range tableRow.FindAllStringSubmatch(rest[:j], -1) {
		cells := tableCell.FindAllStringSubmatch(row[1], -1)
		if len(cells) < 4 {
			continue
		}
		text := func(k int) string { return strings.TrimSpace(anyTag.ReplaceAllString(cells[k][1], "")) }
		// 台新 writes 2451 TT.
		code := strings.TrimSuffix(text(0), " TT")
		if !domesticSymbol.MatchString(code) {
			continue
		}
		n, err := number(text(2))
		if err != nil || n < 0 {
			return nil, nil, fmt.Errorf("%s %s 股數 %q 無效", issuer, code, text(2))
		}
		w, _ := number(text(3))
		shares[code] += n
		weights[code] += w
	}
	return shares, weights, nil
}

// KGIETFs reads 凱基's ETFs by short name (the exchange's name): its list
// names no tickers.
func (o *Official) KGIETFs(ctx context.Context) (map[string]IssuerETF, error) {
	body, err := o.issuerGet(ctx, KGIListURL)
	if err != nil {
		return nil, err
	}
	return ParseKGIETFs(body)
}

// ParseKGIETFs reads 凱基's fund list.
func ParseKGIETFs(body []byte) (map[string]IssuerETF, error) {
	out := map[string]IssuerETF{}
	for _, m := range kgiFund.FindAllStringSubmatch(html.UnescapeString(string(body)), -1) {
		out[strings.TrimSpace(m[2])] = IssuerETF{Code: m[1]}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("凱基投信 ETF 清單格式不符")
	}
	return out, nil
}

// KGIPortfolio reads the portfolio of a fund announced on day.
func (o *Official) KGIPortfolio(ctx context.Context, fundID string, day time.Time) ([]byte, error) {
	return o.issuerForm(ctx, KGIPortfolioURL, url.Values{"fundID": {fundID}, "queryDate": {day.Format("2006/01/02")}})
}

// ParseKGIPortfolio reads 凱基's portfolio page: its title names the ETF,
// the first dated label the holdings' day, and the table after the 股票
// heading the stocks.
func ParseKGIPortfolio(body []byte, ticker string) (*ETFPortfolio, error) {
	page := html.UnescapeString(string(body))
	if m := kgiTicker.FindStringSubmatch(page); m != nil && m[1] != ticker {
		return nil, fmt.Errorf("凱基投信投資組合是 %s，不是 %s", m[1], ticker)
	}
	m := kgiDay.FindStringSubmatch(page)
	if m == nil {
		return nil, nil
	}
	day, err := time.Parse("2006/01/02", m[1])
	if err != nil {
		return nil, fmt.Errorf("凱基投信投資組合日期 %q 無效", m[1])
	}
	shares, weights, err := shareTable(page, kgiStocks, "凱基投信")
	if err != nil {
		return nil, err
	}
	return &ETFPortfolio{Issuer: "kgi", Ticker: ticker, TradeDate: day.Format(time.DateOnly), Shares: shares, Weights: weights}, nil
}

// EzmoneyETFs reads 統一's ETFs by ticker from the list in its PCF page.
func (o *Official) EzmoneyETFs(ctx context.Context) (map[string]IssuerETF, error) {
	jar, _ := cookiejar.New(nil)
	body, err := o.issuerRequest(ctx, "GET", EzmoneyListURL, "", "", jar)
	if err != nil {
		return nil, err
	}
	return ParseEzmoneyETFs(body)
}

// ParseEzmoneyETFs reads the fund list 統一's PCF page carries.
func ParseEzmoneyETFs(body []byte) (map[string]IssuerETF, error) {
	m := ezFunds.FindSubmatch(body)
	if m == nil {
		return nil, fmt.Errorf("統一投信 ETF 清單格式不符")
	}
	var funds []struct {
		Code  string `json:"sFundCode"`
		Stock string `json:"sStockNo"`
	}
	if err := json.Unmarshal([]byte(html.UnescapeString(string(m[1]))), &funds); err != nil {
		return nil, fmt.Errorf("統一投信 ETF 清單格式不符")
	}
	out := map[string]IssuerETF{}
	for _, f := range funds {
		if t := strings.TrimSpace(f.Stock); t != "" && f.Code != "" {
			out[t] = IssuerETF{Code: strings.TrimSpace(f.Code)}
		}
	}
	return out, nil
}

// EzmoneyPortfolioOn reads the portfolio of a fund announced on day (a
// Republic of China date). The site sets a cookie on the first request.
func (o *Official) EzmoneyPortfolioOn(ctx context.Context, fundCode string, day time.Time) ([]byte, error) {
	body, _ := json.Marshal(map[string]any{"fundCode": fundCode, "date": fmt.Sprintf("%d/%s", day.Year()-1911, day.Format("01/02")), "specificDate": true})
	jar, _ := cookiejar.New(nil)
	return o.issuerRequest(ctx, "POST", EzmoneyPortfolio, "application/json", string(body), jar)
}

var ezDate = regexp.MustCompile(`/Date\((\d+)`)

// ParseEzmoneyPortfolio reads 統一's portfolio: the 股票 (ST) asset's
// details, as of TranDate.
func ParseEzmoneyPortfolio(body []byte, ticker string) (*ETFPortfolio, error) {
	var page struct {
		PCF []struct {
			TranDate string `json:"TranDate"`
		} `json:"pcf"`
		Fund *struct {
			Stock string `json:"sStockNo"`
		} `json:"fund"`
		Asset []struct {
			AssetCode string `json:"AssetCode"`
			Details   []struct {
				Code     string  `json:"DetailCode"`
				Share    float64 `json:"Share"`
				NavRate  float64 `json:"NavRate"`
				TranDate string  `json:"TranDate"`
			} `json:"Details"`
		} `json:"asset"`
	}
	if err := json.Unmarshal(body, &page); err != nil {
		return nil, fmt.Errorf("統一投信投資組合格式不符")
	}
	if page.Fund != nil && strings.TrimSpace(page.Fund.Stock) != "" && strings.TrimSpace(page.Fund.Stock) != ticker {
		return nil, fmt.Errorf("統一投信投資組合是 %s，不是 %s", strings.TrimSpace(page.Fund.Stock), ticker)
	}
	trade := ""
	if len(page.PCF) > 0 {
		trade = page.PCF[0].TranDate
	}
	for _, a := range page.Asset {
		for _, d := range a.Details {
			if trade == "" {
				trade = d.TranDate
			}
		}
	}
	m := ezDate.FindStringSubmatch(trade)
	if m == nil {
		return nil, nil
	}
	ms, _ := strconv.ParseInt(m[1], 10, 64)
	day := time.UnixMilli(ms).In(time.FixedZone("Asia/Taipei", 8*3600))
	p := &ETFPortfolio{Issuer: "ezmoney", Ticker: ticker, TradeDate: day.Format(time.DateOnly), Shares: map[string]float64{}, Weights: map[string]float64{}}
	for _, a := range page.Asset {
		if a.AssetCode != "ST" {
			continue
		}
		for _, d := range a.Details {
			code := strings.TrimSpace(d.Code)
			if !domesticSymbol.MatchString(code) {
				continue
			}
			if d.Share < 0 {
				return nil, fmt.Errorf("統一投信 %s 股數 %v 無效", code, d.Share)
			}
			p.Shares[code] += d.Share
			p.Weights[code] += d.NavRate
		}
	}
	return p, nil
}

// SinopacPortfolio reads 永豐's portfolio of an ETF (by ticker) announced on day.
func (o *Official) SinopacPortfolio(ctx context.Context, ticker string, day time.Time) ([]byte, error) {
	return o.issuerForm(ctx, SinopacPortfolioAt+url.PathEscape(ticker), url.Values{"fundId": {ticker}, "hDate": {day.Format(time.DateOnly)}, "op": {"1"}})
}

// ParseSinopacPortfolio reads 永豐's portfolio page: 資料日期 is the
// holdings' day and the table after the 股票 title the stocks.
func ParseSinopacPortfolio(body []byte, ticker string) (*ETFPortfolio, error) {
	page := html.UnescapeString(string(body))
	if m := sinopacETF.FindStringSubmatch(page); m != nil && m[1] != ticker {
		return nil, fmt.Errorf("永豐投信投資組合是 %s，不是 %s", m[1], ticker)
	}
	m := sinopacDay.FindStringSubmatch(page)
	if m == nil {
		return nil, nil
	}
	day, err := time.Parse("2006/01/02", m[1])
	if err != nil {
		return nil, fmt.Errorf("永豐投信投資組合日期 %q 無效", m[1])
	}
	shares, weights, err := shareTable(page, sinopacStocks, "永豐投信")
	if err != nil {
		return nil, err
	}
	return &ETFPortfolio{Issuer: "sinopac", Ticker: ticker, TradeDate: day.Format(time.DateOnly), Shares: shares, Weights: weights}, nil
}

// TaishinPortfolioURL is 台新's portfolio page: a form of the ETF and the
// day it was announced (the previous trading day's close). Its older
// portfolios list only some of the stocks.
const TaishinPortfolioURL = "https://www.tsit.com.tw/ETF/Home/Pcf"

// TaishinPortfolio reads 台新's portfolio of an ETF announced on day.
func (o *Official) TaishinPortfolio(ctx context.Context, ticker string, day time.Time) ([]byte, error) {
	return o.issuerForm(ctx, TaishinPortfolioURL, url.Values{"DATA_DATE": {day.Format(time.DateOnly)}, "ETF_ID": {ticker}, "FUND_TYPE": {"ALL"}})
}

// ParseTaishinPortfolio reads 台新's portfolio page: the day in front of
// 每基數 (its per-unit values) is the holdings' day, the table after the 股票
// card the stocks.
func ParseTaishinPortfolio(body []byte, ticker string) (*ETFPortfolio, error) {
	page := html.UnescapeString(string(body))
	if m := taishinETF.FindStringSubmatch(page); m != nil && m[1] != ticker {
		return nil, fmt.Errorf("台新投信投資組合是 %s，不是 %s", m[1], ticker)
	}
	m := taishinDay.FindStringSubmatch(page)
	if m == nil {
		return nil, nil
	}
	day, err := time.Parse("2006/1/2", m[1])
	if err != nil {
		return nil, fmt.Errorf("台新投信投資組合日期 %q 無效", m[1])
	}
	shares, weights, err := shareTable(page, taishinStocks, "台新投信")
	if err != nil {
		return nil, err
	}
	return &ETFPortfolio{Issuer: "taishin", Ticker: ticker, TradeDate: day.Format(time.DateOnly), Shares: shares, Weights: weights}, nil
}

// MegaPortfolioURL is 兆豐's portfolio page, an ASP.NET form: a query posts
// back the page's hidden fields with a fund (its own number, not the
// ticker) and the day the portfolio was announced (the previous trading
// day's close).
const MegaPortfolioURL = "https://www.megafunds.com.tw/MEGA/etf/trade_pcf.aspx"

var (
	megaHidden = regexp.MustCompile(`<input[^>]*type="hidden"[^>]*>`)
	megaName   = regexp.MustCompile(`name="([^"]*)"`)
	megaValue  = regexp.MustCompile(`value="([^"]*)"`)
	megaSelect = regexp.MustCompile(`(?s)<select[^>]*id="fund_id"[^>]*>(.*?)</select>`)
	megaOption = regexp.MustCompile(`<option[^>]*value="(\d+)"`)
	megaTicker = regexp.MustCompile(`股票代號：\s*(00\d{2,4}[A-Z]?)`)
	megaStocks = regexp.MustCompile(`股票(?:\s*<[^>]+>)*\s*<table`)
)

// MegaSession is 兆豐's form: the hidden fields a query posts back, its
// cookies and its funds.
type MegaSession struct {
	o      *Official
	jar    http.CookieJar
	fields url.Values
	Funds  []string
}

// MegaSession reads 兆豐's form.
func (o *Official) MegaSession(ctx context.Context) (*MegaSession, error) {
	jar, _ := cookiejar.New(nil)
	body, err := o.issuerRequest(ctx, "GET", MegaPortfolioURL, "", "", jar)
	if err != nil {
		return nil, err
	}
	return newMegaSession(o, jar, body)
}

// newMegaSession reads the form's hidden fields and funds from its page.
func newMegaSession(o *Official, jar http.CookieJar, body []byte) (*MegaSession, error) {
	s := &MegaSession{o: o, jar: jar}
	if err := s.read(body); err != nil {
		return nil, err
	}
	if m := megaSelect.FindSubmatch(body); m != nil {
		for _, f := range megaOption.FindAllSubmatch(m[1], -1) {
			s.Funds = append(s.Funds, string(f[1]))
		}
	}
	if len(s.Funds) == 0 {
		return nil, fmt.Errorf("兆豐投信基金清單格式不符")
	}
	return s, nil
}

func (s *MegaSession) read(body []byte) error {
	fields := url.Values{}
	for _, input := range megaHidden.FindAll(body, -1) {
		name, value := megaName.FindSubmatch(input), megaValue.FindSubmatch(input)
		if name != nil {
			v := ""
			if value != nil {
				v = html.UnescapeString(string(value[1]))
			}
			fields.Set(html.UnescapeString(string(name[1])), v)
		}
	}
	if fields.Get("__VIEWSTATE") == "" {
		return fmt.Errorf("兆豐投信網頁格式不符")
	}
	s.fields = fields
	return nil
}

// Portfolio reads the portfolio of a fund announced on day.
func (s *MegaSession) Portfolio(ctx context.Context, fundID string, day time.Time) ([]byte, error) {
	form := url.Values{}
	for k, v := range s.fields {
		form[k] = v
	}
	form.Set("ctl00$ContentPlaceHolder1$category_id", "")
	form.Set("ctl00$ContentPlaceHolder1$fund_id", fundID)
	form.Set("ctl00$ContentPlaceHolder1$qdt", day.Format("2006/01/02"))
	form.Set("ctl00$ContentPlaceHolder1$button2", "查 詢")
	body, err := s.o.issuerRequest(ctx, "POST", MegaPortfolioURL, "application/x-www-form-urlencoded", form.Encode(), s.jar)
	if err != nil {
		return nil, err
	}
	if s.read(body) != nil {
		s.fields = form
	}
	return body, nil
}

// MegaTicker is the ticker a 兆豐 portfolio page is of.
func MegaTicker(body []byte) string {
	if m := megaTicker.FindStringSubmatch(html.UnescapeString(string(body))); m != nil {
		return m[1]
	}
	return ""
}

// ParseMegaPortfolio reads 兆豐's portfolio page: the day in front of 每基數
// is the holdings' day, the table after 股票 the stocks.
func ParseMegaPortfolio(body []byte, ticker string) (*ETFPortfolio, error) {
	page := html.UnescapeString(string(body))
	if t := MegaTicker(body); t != "" && t != ticker {
		return nil, fmt.Errorf("兆豐投信投資組合是 %s，不是 %s", t, ticker)
	}
	m := taishinDay.FindStringSubmatch(page)
	if m == nil {
		return nil, nil
	}
	day, err := time.Parse("2006/1/2", m[1])
	if err != nil {
		return nil, fmt.Errorf("兆豐投信投資組合日期 %q 無效", m[1])
	}
	shares, weights, err := shareTable(page, megaStocks, "兆豐投信")
	if err != nil {
		return nil, err
	}
	return &ETFPortfolio{Issuer: "mega", Ticker: ticker, TradeDate: day.Format(time.DateOnly), Shares: shares, Weights: weights}, nil
}

// MegaETFs reads 兆豐's funds by ticker: its form names none, so each fund is
// queried once (eleven requests) for the ticker its page shows.
func (o *Official) MegaETFs(ctx context.Context) (map[string]IssuerETF, error) {
	s, err := o.MegaSession(ctx)
	if err != nil {
		return nil, err
	}
	out := map[string]IssuerETF{}
	for _, fund := range s.Funds {
		body, err := s.Portfolio(ctx, fund, time.Now())
		if err != nil {
			return nil, err
		}
		if t := MegaTicker(body); t != "" {
			out[t] = IssuerETF{Code: fund}
		}
	}
	return out, nil
}
