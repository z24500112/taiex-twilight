package provider

import (
	"context"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"twstock/internal/store"
)

// ETFQuarterHoldingsURL is MOPS's report of the listed ETFs' holdings at a
// quarter's end (基金每季持股明細, t78sb04_q2): every stock a fund holds, as a
// percentage of its net assets with two decimals. SITCA's IN2630 lists only
// the positions of 1% and more; this one lists them all, which is where the
// big ETFs' small positions come from.
const ETFQuarterHoldingsURL = "https://mopsov.twse.com.tw/mops/web/ajax_t78sb04"

// ETFQuarterReports are MOPS's two reports of the listed ETFs' quarterly
// holdings: the passive ETFs' and the active ETFs' (t78sb39_q4, since 2025),
// in the same layout.
var ETFQuarterReports = map[string]string{
	"passive": ETFQuarterHoldingsURL,
	"active":  "https://mopsov.twse.com.tw/mops/web/ajax_t78sb39_q4",
}

// ETFQuarterHolding is one stock of one fund at a quarter's end.
type ETFQuarterHolding struct {
	// Company is the MOPS company code (A00005 for 元大投信); SITCA writes
	// it A0005.
	Company string  `json:"company"`
	Fund    string  `json:"fund"`
	Symbol  string  `json:"symbol"`
	Ratio   float64 `json:"ratio"`
}

var (
	etfQuarterLabel  = regexp.MustCompile(`^(?:民國)?(\d{2,3})年第(\d)季$`)
	etfQuarterSymbol = regexp.MustCompile(`^\d{4,6}[A-Z]?$`)
	etfQuarterRatio  = regexp.MustCompile(`^(\d+(?:\.\d+)?)%$`)
)

// ETFQuarterHoldingsPage reads a report of a quarter (ROC year).
func (o *Official) ETFQuarterHoldingsPage(ctx context.Context, report string, year, season int) ([]byte, error) {
	address, ok := ETFQuarterReports[report]
	if !ok {
		return nil, fmt.Errorf("未知的基金季持股報表 %s", report)
	}
	form := url.Values{"encodeURIComponent": {"1"}, "TYPEK": {"all"}, "step": {"1"}, "firstin": {"true"},
		"FUNTYPE": {"02"}, "year": {strconv.Itoa(year)}, "season": {fmt.Sprintf("%02d", season)}, "fund_no": {"0"}}
	cooldown := time.Duration(0)
	if o.Store != nil {
		release, e := o.Store.SourceRequest(ctx, address)
		if e != nil {
			return nil, e
		}
		defer func() { release(cooldown) }()
	}
	req, _ := http.NewRequestWithContext(ctx, "POST", address, strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("User-Agent", "TWStock-Local/1.0")
	res, e := o.HTTP.Do(req)
	if e != nil {
		return nil, fmt.Errorf("公開資訊觀測站連線失敗")
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusTooManyRequests {
		cooldown = store.SourceRetryAfter(res.Header.Get("Retry-After"))
		return nil, &store.SourceCooldownError{RetryAfter: cooldown}
	}
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("公開資訊觀測站 HTTP %d", res.StatusCode)
	}
	return io.ReadAll(io.LimitReader(res.Body, 16<<20))
}

// ParseETFQuarterHoldings reads a t78sb04_q2 page of a quarter (ROC year).
// A page without funds ("查無符合條件之資料") is nil without an error; a page
// of another quarter, or one whose funds have no rows, is an error.
func ParseETFQuarterHoldings(page []byte, year, season int) ([]ETFQuarterHolding, error) {
	var cells []string
	for _, cell := range mopsCell.FindAllStringSubmatch(string(page), -1) {
		text := strings.TrimSpace(strings.ReplaceAll(html.UnescapeString(mopsTag.ReplaceAllString(cell[1], "")), " ", " "))
		if text != "" {
			cells = append(cells, text)
		}
	}
	if len(cells) == 0 {
		if strings.Contains(string(page), "查無") {
			return nil, nil
		}
		return nil, fmt.Errorf("觀測站基金季持股頁面格式不符")
	}
	var rows []ETFQuarterHolding
	fund, company, funds := "", "", 0
	for i, cell := range cells {
		if m := etfQuarterLabel.FindStringSubmatch(cell); m != nil {
			if m[1] != strconv.Itoa(year) || m[2] != strconv.Itoa(season) {
				return nil, fmt.Errorf("觀測站基金季持股是 %s 年第 %s 季，不是 %d 年第 %d 季", m[1], m[2], year, season)
			}
			continue
		}
		if code, ok := strings.CutPrefix(cell, "公司代號："); ok {
			if i == 0 {
				return nil, fmt.Errorf("觀測站基金季持股缺少基金名稱")
			}
			fund, company = strings.TrimSpace(cells[i-1]), strings.TrimSpace(code)
			funds++
			continue
		}
		if company == "" || !etfQuarterSymbol.MatchString(cell) || i+2 >= len(cells) {
			continue
		}
		m := etfQuarterRatio.FindStringSubmatch(cells[i+2])
		if m == nil {
			continue
		}
		ratio, err := strconv.ParseFloat(m[1], 64)
		if err != nil || ratio > 100 {
			return nil, fmt.Errorf("%s %s 持股比率 %q 無效", fund, cell, cells[i+2])
		}
		rows = append(rows, ETFQuarterHolding{Company: company, Fund: fund, Symbol: cell, Ratio: ratio})
	}
	if funds == 0 {
		if strings.Contains(string(page), "查無") {
			return nil, nil
		}
		return nil, fmt.Errorf("觀測站基金季持股頁面格式不符")
	}
	if len(rows) == 0 {
		return nil, fmt.Errorf("觀測站基金季持股沒有任何持股")
	}
	return rows, nil
}
