package provider

import (
	"context"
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

// SITCAHoldingsURL is the Securities Investment Trust & Consulting
// Association's quarterly report of the funds' holdings (IN2630): for a
// quarter and a fund company, every holding of each of its funds with the
// market value at the quarter's end and its share of the fund's net assets.
// It is an ASP.NET form: a query posts the page's own state back.
const SITCAHoldingsURL = "https://www.sitca.org.tw/ROC/Industry/IN2630.aspx"

const sitcaField = "ctl00$ContentPlaceHolder1$"

// SITCAHolding is one domestic listed or OTC stock a fund held at a
// quarter's end. Amount is in NT dollars.
type SITCAHolding struct {
	Fund, Kind, Symbol, Name string
	Amount                   float64
	NAVPercent               *float64
}

// SITCASession is the report page: the quarters (YYYYMM) and the fund
// companies it offers, and the form state of the page last served, with the
// quarter and company that page answered for.
type SITCASession struct {
	official  *Official
	client    *http.Client
	hidden    url.Values
	button    string
	quarter   string
	company   string
	Quarters  []string
	Companies []string
	names     map[string]string
}

var (
	sitcaHidden = regexp.MustCompile(`<input type="hidden" name="([^"]+)" id="[^"]*" value="([^"]*)"`)
	sitcaButton = regexp.MustCompile(`name="ctl00\$ContentPlaceHolder1\$BtnQuery" value="([^"]*)"`)
	sitcaSelect = regexp.MustCompile(`(?s)<select name="ctl00\$ContentPlaceHolder1\$(ddlQ_YM|ddlQ_Comid)"[^>]*>(.*?)</select>`)
	sitcaOption = regexp.MustCompile(`<option([^>]*)value="([^"]*)"[^>]*>([^<]*)`)
	sitcaRow    = regexp.MustCompile(`(?is)<tr[^>]*>(.*?)</tr>`)
	sitcaCode   = regexp.MustCompile(`^[0-9]{4,6}[A-Z]?$`)
)

// ParseSITCAForm reads the form state, quarters and companies of the page.
func ParseSITCAForm(page []byte) (*SITCASession, error) {
	text := string(page)
	s := &SITCASession{names: map[string]string{}}
	s.read(text)
	if b := sitcaButton.FindStringSubmatch(text); b != nil {
		s.button = html.UnescapeString(b[1])
	}
	for _, m := range sitcaSelect.FindAllStringSubmatch(text, -1) {
		var values []string
		for _, o := range sitcaOption.FindAllStringSubmatch(m[2], -1) {
			values = append(values, o[2])
			if m[1] == "ddlQ_Comid" {
				s.names[o[2]] = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(html.UnescapeString(o[3])), o[2]))
			}
		}
		if m[1] == "ddlQ_YM" {
			s.Quarters = values
		} else {
			s.Companies = values
		}
	}
	if s.hidden.Get("__VIEWSTATE") == "" || s.button == "" || len(s.Quarters) == 0 || len(s.Companies) == 0 {
		return nil, fmt.Errorf("投信投顧公會基金持股頁面格式不符")
	}
	return s, nil
}

// read keeps a served page's form state and the quarter and company it
// selects. A page without form state keeps the previous one.
func (s *SITCASession) read(text string) {
	hidden := url.Values{}
	for _, m := range sitcaHidden.FindAllStringSubmatch(text, -1) {
		hidden.Set(m[1], html.UnescapeString(m[2]))
	}
	if hidden.Get("__VIEWSTATE") != "" {
		s.hidden = hidden
	}
	s.quarter, s.company = "", ""
	for _, m := range sitcaSelect.FindAllStringSubmatch(text, -1) {
		for _, o := range sitcaOption.FindAllStringSubmatch(m[2], -1) {
			if !strings.Contains(o[1], "selected") {
				continue
			}
			if m[1] == "ddlQ_YM" {
				s.quarter = o[2]
			} else {
				s.company = o[2]
			}
		}
	}
}

// ParseSITCAHoldings reads the domestic listed and OTC stock holdings of a
// report page. A company without funds for the quarter has no table.
func ParseSITCAHoldings(page []byte) ([]SITCAHolding, error) {
	text := string(page)
	if !strings.Contains(text, sitcaField+"ddlQ_YM") {
		return nil, fmt.Errorf("投信投顧公會基金持股查詢結果格式不符")
	}
	start := strings.Index(text, "DTHeader")
	if start < 0 {
		return []SITCAHolding{}, nil
	}
	table := text[start:]
	if end := strings.Index(table, "</table>"); end >= 0 {
		table = table[:end]
	}
	holdings := []SITCAHolding{}
	fund := ""
	for _, row := range sitcaRow.FindAllStringSubmatch(table, -1) {
		if strings.Contains(row[1], "DTHeader") {
			continue
		}
		var cells []string
		for _, cell := range mopsCell.FindAllStringSubmatch(row[1], -1) {
			cells = append(cells, strings.TrimSpace(html.UnescapeString(mopsTag.ReplaceAllString(cell[1], ""))))
		}
		switch len(cells) {
		case 9:
			fund, cells = cells[0], cells[1:]
		case 8:
		default:
			continue
		}
		kind, code := cells[0], cells[1]
		if !strings.HasPrefix(kind, "國內上市") && !strings.HasPrefix(kind, "國內上櫃") || !sitcaCode.MatchString(code) {
			continue
		}
		if fund == "" {
			return nil, fmt.Errorf("投信投顧公會基金持股缺基金名稱：%s", code)
		}
		amount, err := strconv.ParseFloat(strings.ReplaceAll(cells[3], ",", ""), 64)
		if err != nil || amount < 0 {
			return nil, fmt.Errorf("投信投顧公會基金持股金額 %q 無效", cells[3])
		}
		h := SITCAHolding{Fund: fund, Kind: kind, Symbol: code, Name: cells[2], Amount: amount}
		if v, err := strconv.ParseFloat(strings.ReplaceAll(cells[7], ",", ""), 64); err == nil {
			h.NAVPercent = &v
		}
		holdings = append(holdings, h)
	}
	return holdings, nil
}

// OpenSITCA reads the report page. Its form state and cookies are kept for
// the queries that follow.
func (o *Official) OpenSITCA(ctx context.Context) (*SITCASession, error) {
	jar, _ := cookiejar.New(nil)
	client := *o.HTTP
	client.Jar = jar
	page, err := o.sitcaRequest(ctx, &client, "GET", nil)
	if err != nil {
		return nil, err
	}
	s, err := ParseSITCAForm(page)
	if err != nil {
		return nil, err
	}
	s.official, s.client = o, &client
	return s, nil
}

// Offered is the quarters and fund companies the page lists.
func (s *SITCASession) Offered() (quarters, companies []string) { return s.Quarters, s.Companies }

// CompanyName is a fund company's name as the page lists it.
func (s *SITCASession) CompanyName(company string) string { return s.names[company] }

// Holdings queries one quarter (YYYYMM) of one fund company. The page lists
// the companies of its selected quarter: a query that changes the quarter is
// answered for that quarter's first company, so it is posted again from the
// page it returned. A page that answers for another quarter or company is an
// error, never that company's holdings.
func (s *SITCASession) Holdings(ctx context.Context, quarter, company string) ([]SITCAHolding, error) {
	for range 2 {
		form := url.Values{}
		for k, v := range s.hidden {
			form[k] = v
		}
		form.Set(sitcaField+"ddlQ_YM", quarter)
		form.Set(sitcaField+"rdo1", "rbComid")
		form.Set(sitcaField+"ddlQ_Comid", company)
		form.Set(sitcaField+"BtnQuery", s.button)
		page, err := s.official.sitcaRequest(ctx, s.client, "POST", form)
		if err != nil {
			return nil, err
		}
		s.read(string(page))
		if s.quarter == quarter && s.company == company {
			return ParseSITCAHoldings(page)
		}
		if s.quarter != quarter {
			break
		}
	}
	return nil, fmt.Errorf("投信投顧公會回覆的季別或投信公司與查詢不符：查詢 %s %s，回覆 %s %s", quarter, company, s.quarter, s.company)
}

func (o *Official) sitcaRequest(ctx context.Context, client *http.Client, method string, form url.Values) ([]byte, error) {
	cooldown := time.Duration(0)
	if o.Store != nil {
		release, err := o.Store.SourceRequest(ctx, SITCAHoldingsURL)
		if err != nil {
			return nil, err
		}
		defer func() { release(cooldown) }()
	}
	var body io.Reader
	if form != nil {
		body = strings.NewReader(form.Encode())
	}
	req, _ := http.NewRequestWithContext(ctx, method, SITCAHoldingsURL, body)
	if form != nil {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	req.Header.Set("User-Agent", "TWStock-Local/1.0")
	res, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("投信投顧公會連線失敗")
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusTooManyRequests || res.StatusCode == http.StatusServiceUnavailable {
		cooldown = store.SourceRetryAfter(res.Header.Get("Retry-After"))
		return nil, &store.SourceCooldownError{RetryAfter: cooldown}
	}
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("投信投顧公會 HTTP %d", res.StatusCode)
	}
	return io.ReadAll(io.LimitReader(res.Body, 64<<20))
}
