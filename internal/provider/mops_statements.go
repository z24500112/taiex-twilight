package provider

import (
	"context"
	"fmt"
	"html"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"golang.org/x/text/encoding/traditionalchinese"
	"twstock/internal/store"
)

// MOPSLine is one line of the comprehensive income statement on MOPS's IFRS
// financial statement page (t164sb01): its account code, its English label
// and the current period's amounts in thousands of TWD by duration in months.
// A first-quarter report has the quarter, a second or third quarter report the
// quarter and the year to date, and a fourth quarter report only the year.
type MOPSLine struct {
	Code, Label string
	Amounts     map[int]float64
}

var (
	mopsRow     = regexp.MustCompile(`(?is)<tr[^>]*>(.*?)</tr>`)
	mopsCell    = regexp.MustCompile(`(?is)<t[dh][^>]*>(.*?)</t[dh]>`)
	mopsTag     = regexp.MustCompile(`(?s)<[^>]+>`)
	mopsCode    = regexp.MustCompile(`^[A-Z]?\d{4,6}$`)
	mopsNumber  = regexp.MustCompile(`^\(?-?[\d,]+(\.\d+)?\)?$`)
	mopsSection = regexp.MustCompile(`Statement of Comprehensive Income|Balance Sheet|Statements of Cash Flows|Statements of Change in Equity`)
)

// MOPSStatementURL is the page of a company's consolidated statements for a
// fiscal year and quarter (season 1 to 4).
func MOPSStatementURL(symbol string, year, season int) string {
	return mopsStatementURL(symbol, year, season, "C")
}

// MOPSIndividualURL is the page of the statements of a company without
// subsidiaries. It has none for a company that consolidates.
func MOPSIndividualURL(symbol string, year, season int) string {
	return mopsStatementURL(symbol, year, season, "A")
}

func mopsStatementURL(symbol string, year, season int, report string) string {
	return fmt.Sprintf("https://mopsov.twse.com.tw/server-java/t164sb01?step=1&CO_ID=%s&SYEAR=%d&SSEASON=%d&REPORT_ID=%s", symbol, year, season, report)
}

// mopsStatementRows are the cells of each line of one statement of a t164sb01
// page: its account code, its label and its columns.
func mopsStatementRows(page []byte, statement string) ([][]string, error) {
	decoded, err := traditionalchinese.Big5.NewDecoder().Bytes(page)
	if err != nil {
		return nil, err
	}
	text := string(decoded)
	sections := mopsSection.FindAllStringIndex(text, -1)
	var rows [][]string
	for _, row := range mopsRow.FindAllStringSubmatchIndex(text, -1) {
		// The statement a row belongs to is the last title before it.
		section := ""
		for _, s := range sections {
			if s[0] < row[0] {
				section = text[s[0]:s[1]]
			}
		}
		if section != statement {
			continue
		}
		var cells []string
		for _, cell := range mopsCell.FindAllStringSubmatch(text[row[2]:row[3]], -1) {
			cells = append(cells, strings.TrimSpace(html.UnescapeString(mopsTag.ReplaceAllString(cell[1], ""))))
		}
		if len(cells) >= 3 {
			rows = append(rows, cells)
		}
	}
	return rows, nil
}

// MOPSPreferred is the preference share capital in thousands of TWD on the
// balance sheet of a t164sb01 page at the end of its quarter: line 3120, or
// 31103 for financial companies. Preference shares carried as a liability are
// another line and no equity.
type MOPSPreferred struct {
	Code   string
	Amount float64
}

// ParseMOPSPreferred reads the preference share capital of a t164sb01 page.
// Most companies have no such line, and it reports nil.
func ParseMOPSPreferred(page []byte) (*MOPSPreferred, error) {
	rows, err := mopsStatementRows(page, "Balance Sheet")
	if err != nil {
		return nil, err
	}
	for _, cells := range rows {
		if !mopsCode.MatchString(cells[0]) || !strings.HasPrefix(strings.TrimLeft(cells[1], "　 "), "特別股股本") {
			continue
		}
		if amount := mopsAmount(cells[2]); amount != nil {
			return &MOPSPreferred{cells[0], *amount}, nil
		}
	}
	return nil, nil
}

// ParseMOPSTotalAssets reads the total assets in thousands of TWD at the end of
// the quarter of a t164sb01 page, whose code is 1XXX or an industry's own.
func ParseMOPSTotalAssets(page []byte) (*float64, error) {
	rows, err := mopsStatementRows(page, "Balance Sheet")
	if err != nil {
		return nil, err
	}
	for _, cells := range rows {
		if strings.HasSuffix(cells[1], "Total assets") {
			if amount := mopsAmount(cells[2]); amount != nil {
				return amount, nil
			}
		}
	}
	return nil, nil
}

// ParseMOPSIncome reads the comprehensive income statement of a t164sb01 page
// for the given season. It reports no lines when the page has no statement.
func ParseMOPSIncome(page []byte, season int) ([]MOPSLine, error) {
	rows, err := mopsStatementRows(page, "Statement of Comprehensive Income")
	if err != nil {
		return nil, err
	}
	var lines []MOPSLine
	for _, cells := range rows {
		if !mopsCode.MatchString(cells[0]) {
			continue
		}
		label := cells[1]
		if i := strings.LastIndex(label, "　"); i >= 0 {
			label = strings.TrimSpace(label[i+len("　"):])
		}
		var amounts []*float64
		for _, cell := range cells[2:] {
			amounts = append(amounts, mopsAmount(cell))
		}
		// The current period's columns: the quarter, and from the second
		// quarter on the year to date, which a fourth quarter report has alone.
		current := map[int]float64{}
		switch {
		case len(amounts) >= 4 && (season == 2 || season == 3):
			if amounts[0] != nil {
				current[3] = *amounts[0]
			}
			if amounts[2] != nil {
				current[season*3] = *amounts[2]
			}
		case len(amounts) >= 2 && (season == 1 || season == 4):
			if amounts[0] != nil {
				current[season*3] = *amounts[0]
			}
		default:
			continue
		}
		if len(current) > 0 {
			lines = append(lines, MOPSLine{cells[0], label, current})
		}
	}
	return lines, nil
}

// mopsAmount reads "1,234", "(1,234)" or "-1,234". A blank cell has none.
func mopsAmount(cell string) *float64 {
	cell = strings.ReplaceAll(strings.TrimSpace(cell), " ", "")
	if !mopsNumber.MatchString(cell) {
		return nil
	}
	negative := strings.HasPrefix(cell, "(") || strings.HasPrefix(cell, "-")
	value, err := strconv.ParseFloat(strings.Trim(strings.ReplaceAll(cell, ",", ""), "()-"), 64)
	if err != nil {
		return nil
	}
	if negative {
		value = -value
	}
	return &value
}

// MOPSStatementPage downloads one t164sb01 page, sharing the exchange's request
// budget with the site's other official requests.
func (o *Official) MOPSStatementPage(ctx context.Context, symbol string, year, season int) ([]byte, error) {
	return o.mopsPage(ctx, MOPSStatementURL(symbol, year, season))
}

// MOPSIndividualPage downloads the page of a company without subsidiaries.
func (o *Official) MOPSIndividualPage(ctx context.Context, symbol string, year, season int) ([]byte, error) {
	return o.mopsPage(ctx, MOPSIndividualURL(symbol, year, season))
}

func (o *Official) mopsPage(ctx context.Context, address string) ([]byte, error) {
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
