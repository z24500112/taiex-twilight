package analysis

import (
	"slices"
	"sort"
	"strings"
	"time"
)

const OwnershipVersion = "ownership-estimated-20-v4"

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
	// The share count as the 籌碼K線 app takes it: the TDCC holder table's
	// total of the week before the latest one, rounded to 100 lots.
	AppIssued     *float64 `json:"app_issued"`
	AppSharesDate string   `json:"app_shares_date"`
	Revision      int64    `json:"revision"`
	// The day's margin purchase detail in lots: buy - cash repayment - sell
	// is the change from the previous balance.
	MarginBuy       *float64 `json:"margin_buy"`
	MarginSell      *float64 `json:"margin_sell"`
	MarginRepayment *float64 `json:"margin_cash_repayment"`
	MarginYesterday *float64 `json:"margin_yesterday"`
	MarginLimit     *float64 `json:"margin_limit"`
	// Directors' and supervisors' own shares in lots from the latest monthly
	// insider report whose month has ended by the day.
	Directors          *float64 `json:"directors"`
	DirectorsMonth     string   `json:"directors_month"`
	DirectorsPublished string   `json:"directors_published"`
	DirectorsEstimated bool     `json:"directors_published_estimated"`
	// Estimated investment trust and dealer holdings in lots (see
	// EstimateHoldings) and the quarter of the funds' report the trust
	// estimate starts from.
	// The table's trust estimate: each quarter's base is SITCA's IN2630
	// amounts plus the ETFs' positions below 1% of their net assets (MOPS's
	// quarterly holdings, passive and active, priced with the fund's net
	// assets), as the 籌碼K線 app's (3324, 3665, 2471, 6182 and 2330 on
	// 2026-12-09 to the lot).
	TrustHold *float64 `json:"trust_hold"`
	TrustBase string   `json:"trust_base_quarter"`
	// TrustHoldSITCA is the estimate from IN2630 alone (before 2026-12-10).
	TrustHoldSITCA *float64 `json:"trust_hold_sitca"`
	// TrustHoldIssuer is TrustHold with the ETFs whose issuers publish their
	// portfolios (元大, 國泰, 群益) counted by share at the quarter's end:
	// shown beside it.
	TrustHoldIssuer *float64 `json:"trust_hold_issuer"`
	DealerHold      *float64 `json:"dealer_hold"`
	HoldSince       string   `json:"hold_since"`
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
	// Estimated marks a balance derived from flows rather than reported.
	Estimated bool `json:"estimated"`
}
type OwnershipPoint struct {
	OwnershipDay
	WindowFrom   string              `json:"window_from"`
	BaselineDate string              `json:"baseline_date"`
	Categories   []OwnershipCategory `json:"categories"`
	// App is the same table against the 籌碼K線 app's share count, which moves
	// the ratios and the other holders.
	App OwnershipBasis `json:"app"`
}

// OwnershipBasis is the holder table against one share count.
type OwnershipBasis struct {
	Issued     *float64            `json:"issued"`
	SharesDate string              `json:"shares_date"`
	Categories []OwnershipCategory `json:"categories"`
}

// OwnershipOrder is the order of the categories, as the holder table of
// chip apps lists them.
var OwnershipOrder = []string{"directors", "foreign", "trust", "dealer", "margin", "short", "other"}

func number(v float64) *float64 { return &v }

// otherLots is what the issued lots leave after the foreign, trust, dealer,
// margin and short balances. Directors are not taken out: their shares may
// sit in any of the others.
func otherLots(d OwnershipDay) (*float64, string) {
	parts := []*float64{d.Foreign, d.TrustHold, d.DealerHold, d.Margin, d.Short}
	if d.Issued == nil || *d.Issued <= 0 {
		return nil, "截止日有效發行股數缺漏"
	}
	rest := *d.Issued / 1000
	for _, v := range parts {
		if v == nil {
			return nil, "外資、投信、自營商或信用餘額缺漏"
		}
		rest -= *v
	}
	if rest < 0 {
		return nil, "各分類合計超過發行張數，資料不一致"
	}
	return number(rest), ""
}

// DeriveOwnership gives each day's holder table against the site's share
// count, and in App the same table against the 籌碼K線 app's share count.
func DeriveOwnership(days []OwnershipDay, kind string) []OwnershipPoint {
	out := deriveOwnership(days, kind)
	app := slices.Clone(days)
	for i := range app {
		app[i].Issued, app[i].SharesDate = app[i].AppIssued, app[i].AppSharesDate
	}
	for i, p := range deriveOwnership(app, kind) {
		out[i].App = OwnershipBasis{Issued: p.Issued, SharesDate: p.SharesDate, Categories: p.Categories}
	}
	return out
}

func deriveOwnership(days []OwnershipDay, kind string) []OwnershipPoint {
	out := make([]OwnershipPoint, 0, len(days))
	ratio := func(c *OwnershipCategory, d OwnershipDay) {
		if kind == "etf" {
			c.RatioReason = "不適用"
		} else if d.Issued == nil || *d.Issued <= 0 {
			c.RatioReason = "截止日有效發行股數缺漏"
		} else if c.Balance != nil {
			c.Ratio = number(*c.Balance * 1000 / *d.Issued)
		} else {
			c.RatioReason = c.BalanceReason
		}
	}
	for i, d := range days {
		p := OwnershipPoint{OwnershipDay: d, Categories: []OwnershipCategory{}}
		if i >= 19 {
			p.WindowFrom = days[i-19].Date
		}
		if i >= 20 {
			p.BaselineDate = days[i-20].Date
		}
		directors := OwnershipCategory{ID: "directors", Name: "董監", Balance: d.Directors}
		if directors.Balance == nil {
			directors.BalanceReason = "查無截止日前 4 個月內的董監持股申報"
		}
		ratio(&directors, d)
		if i < 20 {
			directors.ChangeReason = "不足20個市場交易日及比較基準"
		} else if before := days[i-20].Directors; before == nil || directors.Balance == nil {
			directors.ChangeReason = "截止日或比較基準日沒有董監持股申報"
		} else {
			directors.Change = number(*directors.Balance - *before)
		}
		p.Categories = append(p.Categories, directors)
		balances := []*float64{d.Foreign, d.Margin, d.Short}
		for n, id := range []string{"foreign", "margin", "short"} {
			c := OwnershipCategory{ID: id, Name: []string{"外資", "融資", "融券"}[n], Balance: balances[n]}
			if c.Balance == nil {
				c.BalanceReason = "截止日餘額缺漏"
			}
			ratio(&c, d)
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
			c := OwnershipCategory{ID: id, Name: []string{"投信", "自營商"}[n], Balance: []*float64{d.TrustHold, d.DealerHold}[n], Estimated: true}
			if c.Balance == nil {
				c.BalanceReason = "截止日法人買賣超缺漏，無法推算"
			}
			ratio(&c, d)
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
		other := OwnershipCategory{ID: "other", Name: "其他", Estimated: true}
		other.Balance, other.BalanceReason = otherLots(d)
		ratio(&other, d)
		if i < 20 {
			other.ChangeReason = "不足20個市場交易日及比較基準"
		} else if before, _ := otherLots(days[i-20]); before == nil || other.Balance == nil {
			other.ChangeReason = "截止日或比較基準日無法推算"
		} else {
			other.Change = number(*other.Balance - *before)
		}
		p.Categories = append(p.Categories, other)
		sort.SliceStable(p.Categories, func(a, b int) bool {
			return slices.Index(OwnershipOrder, p.Categories[a].ID) < slices.Index(OwnershipOrder, p.Categories[b].ID)
		})
		out = append(out, p)
	}
	return out
}

// InsiderLine is one line of a monthly insider holdings report.
type InsiderLine struct {
	Title   string `json:"title"`
	Name    string `json:"name"`
	Shares  int64  `json:"shares"`
	Related int64  `json:"related"`
}

// DirectorShares is the shares directors and supervisors hold in their own
// name: every line whose title names a director (chairman, vice chairman,
// managing or independent director, a juristic director itself) or a
// supervisor. A juristic director's representative (董事之法人代表人) is left
// out, as the 籌碼K線 app does: the seat's shares are the juristic person's
// line. Related parties, managers and major shareholders are left out too, and
// a person listed under several such titles is counted once.
func DirectorShares(lines []InsiderLine) int64 {
	people := map[string]int64{}
	for _, line := range lines {
		if strings.Contains(line.Title, "代表人") {
			continue
		}
		if strings.Contains(line.Title, "董事") || strings.Contains(line.Title, "監察人") {
			people[line.Name] = max(people[line.Name], line.Shares)
		}
	}
	var total int64
	for _, shares := range people {
		total += shares
	}
	return total
}

// FlowDay is a day's investment trust and dealer net buying in lots; nil
// when the day's institutional trading is missing.
type FlowDay struct {
	Date          string
	Trust, Dealer *float64
}

// TrustAnchor is the investment trust holding in lots at the close of Date,
// the last trading day of a quarter: the market value the funds reported for
// the quarter divided by that day's close.
type TrustAnchor struct {
	Quarter, Date string
	Lots          float64
}

// Holding is a day's estimated trust and dealer holdings; nil when the day's
// flows are missing.
type Holding struct {
	Trust, Dealer *float64
	TrustBase     string
}

// EstimateHoldings estimates trust and dealer holdings from daily net buying,
// as chip data vendors do. Each running total starts at zero on the first
// day and cannot go below zero. A trust anchor replaces the trust total at
// the close of its day; the flows of later days are added to it.
func EstimateHoldings(flows []FlowDay, anchors []TrustAnchor) map[string]Holding {
	out := make(map[string]Holding, len(flows))
	trust, dealer := 0.0, 0.0
	base := ""
	next := 0
	for _, f := range flows {
		for next < len(anchors) && anchors[next].Date < f.Date {
			trust, base = anchors[next].Lots, anchors[next].Quarter
			next++
		}
		h := Holding{}
		if f.Trust != nil {
			trust = max(0, trust+*f.Trust)
		}
		if f.Dealer != nil {
			dealer = max(0, dealer+*f.Dealer)
		}
		for next < len(anchors) && anchors[next].Date == f.Date {
			trust, base = anchors[next].Lots, anchors[next].Quarter
			next++
		}
		if f.Trust != nil {
			h.Trust = number(trust)
		}
		if f.Dealer != nil {
			h.Dealer = number(dealer)
		}
		h.TrustBase = base
		out[f.Date] = h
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
	// The small holders (散戶): every holder of 100 lots or fewer, as a share
	// of all shares, their number and the week's change in percentage points;
	// the same for 200 and 400 lots or fewer.
	RetailRatio     *float64 `json:"retail_ratio"`
	RetailPeople    *float64 `json:"retail_people"`
	RetailChange    *float64 `json:"retail_change"`
	Retail200Ratio  *float64 `json:"retail200_ratio"`
	Retail200People *float64 `json:"retail200_people"`
	Retail200Change *float64 `json:"retail200_change"`
	Retail400Ratio  *float64 `json:"retail400_ratio"`
	Retail400People *float64 `json:"retail400_people"`
	Retail400Change *float64 `json:"retail400_change"`
	Missing         []string `json:"missing"`
	Revision        int64    `json:"revision"`
}

// retailHolderLevels are the holder table's levels up to 100 lots (100,000
// shares); retail200Levels and retail400Levels add the next levels up to 200
// and 400 lots. Holders of more than 400 lots are ratio400's.
var (
	retailHolderLevels = []string{"1-999", "1000-5000", "5001-10000", "10001-15000", "15001-20000", "20001-30000", "30001-40000", "40001-50000", "50001-100000"}
	retail200Levels    = append(append([]string{}, retailHolderLevels...), "100001-200000")
	retail400Levels    = append(append([]string{}, retail200Levels...), "200001-400000")
)

// smallHolders is the share of all shares and the number of the holders of
// the given levels: no share when a level is missing, no number when a level
// has no head count.
func smallHolders(by map[string]HolderRow, levels []string, total *float64, duplicate bool) (ratio, people *float64) {
	small, smallPeople, counted := 0.0, 0.0, true
	if duplicate || total == nil || *total <= 0 {
		return nil, nil
	}
	for _, level := range levels {
		r, ok := by[level]
		if !ok || r.Units == nil || *r.Units < 0 {
			return nil, nil
		}
		small += *r.Units
		if r.People == nil {
			counted = false
		} else {
			smallPeople += *r.People
		}
	}
	if small > *total {
		return nil, nil
	}
	if counted {
		people = number(smallPeople)
	}
	return number(small / *total), people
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
		// A missing small level leaves the retail shares empty without touching
		// the large holders' reasons.
		p.RetailRatio, p.RetailPeople = smallHolders(by, retailHolderLevels, p.Total, duplicate)
		p.Retail200Ratio, p.Retail200People = smallHolders(by, retail200Levels, p.Total, duplicate)
		p.Retail400Ratio, p.Retail400People = smallHolders(by, retail400Levels, p.Total, duplicate)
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
				if p.RetailRatio != nil && prev.RetailRatio != nil {
					p.RetailChange = number((*p.RetailRatio - *prev.RetailRatio) * 100)
				}
				if p.Retail200Ratio != nil && prev.Retail200Ratio != nil {
					p.Retail200Change = number((*p.Retail200Ratio - *prev.Retail200Ratio) * 100)
				}
				if p.Retail400Ratio != nil && prev.Retail400Ratio != nil {
					p.Retail400Change = number((*p.Retail400Ratio - *prev.Retail400Ratio) * 100)
				}
			}
		}
		result = append(result, p)
	}
	return result
}
