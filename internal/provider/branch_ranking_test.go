package provider

import (
	"strings"
	"testing"
	"time"
)

func TestHistoricalBrokerRankingRejectsWrongDateOrDuplicates(t *testing.T) {
	dt, _ := time.Parse("2006-01-02", "2022-09-30")
	header := "<tr><td>基金(00746B) 券商分點-進出明細 單位：張　最後更新日：2022/09/30</td></tr>"
	row := "<tr><td><a href='/z/zc/zco/zco0/zco0.djhtm?a=00746B&amp;b=0039004100300030'>永豐金證券</a></td><td>25</td><td>25</td><td>0</td><td>0%</td>" + strings.Repeat("<td></td>", 5) + "</tr>"
	page := "<table>" + header + row + "</table>"
	b, e := parseBrokerRanking(page, "00746B", dt)
	if e != nil || len(b) != 1 || b[0].ID != "9A00" || b[0].Sell != 25000 {
		t.Fatal(b, e)
	}
	for _, bad := range []string{strings.ReplaceAll(page, "2022/09/30", "2026/09/30"), strings.ReplaceAll(page, "單位：張", "單位：股"), strings.Replace(page, row, row+row, 1), strings.Replace(page, "a=00746B", "a=00784B", 1)} {
		if _, e = parseBrokerRanking(bad, "00746B", dt); e == nil {
			t.Fatal("accepted stale or invalid data")
		}
	}
}
