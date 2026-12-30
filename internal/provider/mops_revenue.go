package provider

import (
	"context"
	"fmt"
	"html"
	"regexp"
	"strings"

	"golang.org/x/text/encoding/traditionalchinese"
)

// MonthRevenue is a company's line of MOPS's table of a month's revenues, in
// TWD: the month's, the month's before and the same month's of the year
// before, as the company states them. A blank one is nil.
type MonthRevenue struct {
	Month, Previous, LastYear *float64
}

// MOPSRevenueBoards are the tables of a month: the companies listed, on the
// OTC and on the emerging market, each with its foreign companies apart.
var MOPSRevenueBoards = []string{"sii/0", "sii/1", "otc/0", "otc/1", "rotc/0", "rotc/1"}

// MOPSRevenueURL is the page of one of MOPSRevenueBoards for a month.
func MOPSRevenueURL(board string, year, month int) string {
	market, foreign, _ := strings.Cut(board, "/")
	return fmt.Sprintf("https://mopsov.twse.com.tw/nas/t21/%s/t21sc03_%d_%d_%s.html", market, year-1911, month, foreign)
}

// MOPSRevenue downloads one table.
func (o *Official) MOPSRevenue(ctx context.Context, board string, year, month int) (map[string]MonthRevenue, error) {
	page, err := o.mopsPage(ctx, MOPSRevenueURL(board, year, month))
	if err != nil {
		return nil, err
	}
	return ParseMOPSRevenue(page)
}

var (
	mopsRevenueColumns = []string{"公司代號", "公司名稱", "當月營收", "上月營收", "去年當月營收"}
	mopsCompany        = regexp.MustCompile(`^\d{4}$`)
)

// ParseMOPSRevenue reads a table by company. Its amounts are in thousands of
// TWD. A page without the columns it is known by is an error, unless it is the
// table's own page that says it has none (查無資料), as that of the foreign
// companies on the emerging market in 2021.
func ParseMOPSRevenue(page []byte) (map[string]MonthRevenue, error) {
	decoded, err := traditionalchinese.Big5.NewDecoder().Bytes(page)
	if err != nil {
		return nil, err
	}
	text := string(decoded)
	known, out := strings.Contains(text, "營業收入統計表") && strings.Contains(text, "查無資料"), map[string]MonthRevenue{}
	for _, row := range mopsRow.FindAllStringSubmatch(text, -1) {
		var cells []string
		for _, cell := range mopsCell.FindAllStringSubmatch(row[1], -1) {
			cells = append(cells, strings.Join(strings.Fields(html.UnescapeString(mopsTag.ReplaceAllString(cell[1], ""))), ""))
		}
		if len(cells) < 10 {
			continue
		}
		if cells[0] == mopsRevenueColumns[0] {
			for i, name := range mopsRevenueColumns {
				if cells[i] != name {
					return nil, fmt.Errorf("公開資訊觀測站月營收彙總表的欄位改變：%s", cells[i])
				}
			}
			known = true
			continue
		}
		if !known || !mopsCompany.MatchString(cells[0]) {
			continue
		}
		var amounts [3]*float64
		for i := range amounts {
			if amount := mopsAmount(cells[2+i]); amount != nil {
				value := *amount * 1000
				amounts[i] = &value
			}
		}
		out[cells[0]] = MonthRevenue{amounts[0], amounts[1], amounts[2]}
	}
	if !known {
		return nil, fmt.Errorf("公開資訊觀測站沒有這個月的營收彙總表")
	}
	return out, nil
}
