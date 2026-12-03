package analysis

import (
	"sort"
	"strings"
	"time"
)

const OwnershipVersion = "ownership-observed-20-v1"

type OwnershipDay struct {
	Date                   string   `json:"date"`
	Foreign                *float64 `json:"foreign"`
	ForeignPublishedRatio  *float64 `json:"foreign_published_ratio"`
	ForeignPublishedShares *float64 `json:"foreign_published_shares"`
	Margin                 *float64 `json:"margin"`
	Short                  *float64 `json:"short"`
	ForeignNet             *float64 `json:"foreign_net"`
	TrustNet               *float64 `json:"trust_net"`
	DealerNet              *float64 `json:"dealer_net"`
	Issued                 *float64 `json:"issued"`
	SharesDate             string   `json:"shares_date"`
	SharesSource           string   `json:"shares_source"`
	Revision               int64    `json:"revision"`
}
type OwnershipCategory struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Balance       *float64 `json:"balance_lots"`
	Ratio         *float64 `json:"ratio"`
	Change        *float64 `json:"change_lots"`
	BalanceReason string   `json:"balance_reason"`
	ChangeReason  string   `json:"change_reason"`
	RatioReason   string   `json:"ratio_reason"`
}
type OwnershipPoint struct {
	OwnershipDay
	WindowFrom   string              `json:"window_from"`
	BaselineDate string              `json:"baseline_date"`
	Categories   []OwnershipCategory `json:"categories"`
}

func number(v float64) *float64 { return &v }
func DeriveOwnership(days []OwnershipDay, kind string) []OwnershipPoint {
	out := make([]OwnershipPoint, 0, len(days))
	for i, d := range days {
		p := OwnershipPoint{OwnershipDay: d, Categories: []OwnershipCategory{}}
		if i >= 19 {
			p.WindowFrom = days[i-19].Date
		}
		if i >= 20 {
			p.BaselineDate = days[i-20].Date
		}
		balances := []*float64{d.Foreign, d.Margin, d.Short}
		for n, id := range []string{"foreign", "margin", "short"} {
			c := OwnershipCategory{ID: id, Name: []string{"外資", "融資", "融券"}[n], Balance: balances[n]}
			if c.Balance == nil {
				c.BalanceReason = "截止日餘額缺漏"
			}
			if kind == "etf" {
				c.RatioReason = "不適用"
			} else if d.Issued == nil || *d.Issued <= 0 {
				c.RatioReason = "截止日有效發行股數缺漏"
			} else if c.Balance != nil {
				c.Ratio = number(*c.Balance * 1000 / *d.Issued)
			} else {
				c.RatioReason = c.BalanceReason
			}
			if i < 20 {
				c.ChangeReason = "不足20個市場交易日及比較基準"
			} else {
				before := []*float64{days[i-20].Foreign, days[i-20].Margin, days[i-20].Short}[n]
				if before == nil || c.Balance == nil {
					c.ChangeReason = "截止日或窗口開始前一交易日餘額缺漏"
				} else {
					c.Change = number(*c.Balance - *before)
				}
			}
			p.Categories = append(p.Categories, c)
		}
		for n, id := range []string{"trust", "dealer"} {
			c := OwnershipCategory{ID: id, Name: []string{"投信", "自營商"}[n], BalanceReason: "來源未提供", RatioReason: "來源未提供"}
			if i < 19 {
				c.ChangeReason = "不足20個市場交易日"
			} else {
				sum := 0.0
				missing := []string{}
				for j := i - 19; j <= i; j++ {
					v := days[j].TrustNet
					if n == 1 {
						v = days[j].DealerNet
					}
					if v == nil {
						missing = append(missing, days[j].Date)
					} else {
						sum += *v
					}
				}
				if len(missing) > 0 {
					c.ChangeReason = "淨買賣超缺漏：" + strings.Join(missing, "、")
				} else {
					c.Change = number(sum)
				}
			}
			p.Categories = append(p.Categories, c)
		}
		p.Categories = append(p.Categories, OwnershipCategory{ID: "other", Name: "其他", BalanceReason: "無法可靠推算", RatioReason: "無法可靠推算", ChangeReason: "各分類可能重疊，且投信、自營商庫存未提供"})
		out = append(out, p)
	}
	return out
}

type HolderRow struct {
	Date     string   `json:"date"`
	Level    string   `json:"HoldingSharesLevel"`
	Units    *float64 `json:"unit"`
	People   *float64 `json:"people"`
	Revision int64    `json:"revision"`
}
type HolderWeek struct {
	Date       string   `json:"date"`
	Total      *float64 `json:"total_shares"`
	Ratio400   *float64 `json:"ratio400"`
	Ratio1000  *float64 `json:"ratio1000"`
	People400  *float64 `json:"people400"`
	People1000 *float64 `json:"people1000"`
	Change400  *float64 `json:"change400"`
	Change1000 *float64 `json:"change1000"`
	Missing    []string `json:"missing"`
	Revision   int64    `json:"revision"`
}

func DeriveHolders(rows []HolderRow) []HolderWeek {
	grouped := map[string][]HolderRow{}
	for _, r := range rows {
		grouped[r.Date] = append(grouped[r.Date], r)
	}
	dates := []string{}
	for d := range grouped {
		dates = append(dates, d)
	}
	sort.Strings(dates)
	result := []HolderWeek{}
	levels := []string{"400001-600000", "600001-800000", "800001-1000000", "morethan1000001"}
	for _, date := range dates {
		p := HolderWeek{Date: date, Missing: []string{}}
		by := map[string]HolderRow{}
		duplicate := false
		for _, r := range grouped[date] {
			k := strings.NewReplacer(",", "", " ", "").Replace(r.Level)
			if _, ok := by[k]; ok {
				duplicate = true
			}
			by[k] = r
			p.Revision = max(p.Revision, r.Revision)
		}
		p.Total = by["total"].Units
		if p.Total == nil || *p.Total <= 0 {
			p.Missing = append(p.Missing, "集保總股數缺漏或為零")
		}
		sum, people := 0.0, 0.0
		all, allPeople := true, true
		for _, level := range levels {
			r, ok := by[level]
			if !ok || r.Units == nil || *r.Units < 0 {
				all = false
				p.Missing = append(p.Missing, "必要持股級距缺漏")
			} else {
				sum += *r.Units
			}
			if r.People == nil {
				allPeople = false
			} else {
				people += *r.People
			}
		}
		if duplicate {
			all = false
			p.Missing = append(p.Missing, "持股級距重複，待查核")
		}
		if all && p.Total != nil && *p.Total > 0 && sum <= *p.Total {
			p.Ratio400 = number(sum / *p.Total)
		}
		large := by[levels[3]]
		if !duplicate && large.Units != nil && *large.Units >= 0 && p.Total != nil && *p.Total > 0 && *large.Units <= *p.Total {
			p.Ratio1000 = number(*large.Units / *p.Total)
		}
		if allPeople && all {
			p.People400 = number(people)
		}
		p.People1000 = large.People
		if len(result) > 0 {
			prev := result[len(result)-1]
			a, _ := time.Parse("2006-01-02", prev.Date)
			b, _ := time.Parse("2006-01-02", date)
			if b.Sub(a) <= 10*24*time.Hour {
				if p.Ratio400 != nil && prev.Ratio400 != nil {
					p.Change400 = number((*p.Ratio400 - *prev.Ratio400) * 100)
				}
				if p.Ratio1000 != nil && prev.Ratio1000 != nil {
					p.Change1000 = number((*p.Ratio1000 - *prev.Ratio1000) * 100)
				}
			}
		}
		result = append(result, p)
	}
	return result
}
