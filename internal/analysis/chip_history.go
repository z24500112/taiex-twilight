package analysis

// These ratios use historical issued shares, not the volume denominator of main N.
const ChipHistoryVersion = "daily-chip-capital-v1"

type ChipDay struct {
	Volume            *float64 `json:"volume"`
	Date              string   `json:"date"`
	HasPrice          bool     `json:"has_price"`
	Foreign           *float64 `json:"foreign_net"`
	Trust             *float64 `json:"trust_net"`
	ForeignBuy        *float64 `json:"foreign_buy"`
	ForeignSell       *float64 `json:"foreign_sell"`
	TrustBuy          *float64 `json:"trust_buy"`
	TrustSell         *float64 `json:"trust_sell"`
	Broker            *float64 `json:"broker_net"`
	Issued            *float64 `json:"issued_shares"`
	SharesDate        *string  `json:"shares_date"`
	SharesSource      *string  `json:"shares_source"`
	InstitutionSource *string  `json:"institution_source"`
	BrokerSource      *string  `json:"broker_source"`
	ConfirmedNoTrades bool     `json:"confirmed_no_trades"`
	Revision          int64    `json:"revision"`
}

type ChipWindow struct {
	Period       int      `json:"period"`
	From         string   `json:"from"`
	NetShares    *float64 `json:"net_shares"`
	Ratio        *float64 `json:"ratio"`
	Status       string   `json:"status"`
	MissingDates []string `json:"missing_dates"`
	Sources      []string `json:"sources"`
	Revision     int64    `json:"revision"`
}

type ChipPoint struct {
	BranchCounts *BrokerBranchCounts `json:"broker_branch_counts"`
	Date         string              `json:"date"`
	Issued       *float64            `json:"issued_shares"`
	SharesDate   *string             `json:"shares_date"`
	SharesSource *string             `json:"shares_source"`
	Foreign      []ChipWindow        `json:"foreign"`
	Trust        []ChipWindow        `json:"trust"`
	Broker       []ChipWindow        `json:"broker"`
}

type BrokerBranchCounts struct {
	Buyers     int   `json:"buyers"`
	Sellers    int   `json:"sellers"`
	Difference int   `json:"difference"`
	Revision   int64 `json:"revision"`
}

func NewBrokerBranchCounts(buyers, sellers int, revision int64) *BrokerBranchCounts {
	return &BrokerBranchCounts{Buyers: buyers, Sellers: sellers, Difference: buyers - sellers, Revision: revision}
}

// Count each branch once on every side it traded, including odd lots.
func (day BranchDay) Counts() *BrokerBranchCounts {
	if !day.Complete || len(day.Branches) == 0 {
		return nil
	}
	var buyers, sellers int
	for _, branch := range day.Branches {
		if branch.Buy > 0 {
			buyers++
		}
		if branch.Sell > 0 {
			sellers++
		}
	}
	return NewBrokerBranchCounts(buyers, sellers, day.Revision)
}

// Days must include missing market sessions. An absent observation is never zero.
func DeriveChipHistory(days []ChipDay, kind, listed string) []ChipPoint {
	return DeriveChipHistoryPeriods(days, kind, listed, []int{1, 5, 10, 20})
}

// DeriveChipHistoryPeriods allows charts to request additional windows without
// changing the periods exposed to saved research and screening definitions.
func DeriveChipHistoryPeriods(days []ChipDay, kind, listed string, periods []int) []ChipPoint {
	result := make([]ChipPoint, 0, len(days))
	for i, day := range days {
		point := ChipPoint{Date: day.Date, Issued: day.Issued, SharesDate: day.SharesDate, SharesSource: day.SharesSource}
		for participant := 0; participant < 3; participant++ {
			windows := make([]ChipWindow, 0, len(periods))
			for _, n := range periods {
				if n < 1 {
					continue
				}
				start := max(0, i-n+1)
				w := ChipWindow{Period: n, From: days[start].Date, Status: "complete", MissingDates: []string{}, Sources: []string{}, Revision: day.Revision}
				sum := 0.0
				seen := map[string]bool{}
				for _, d := range days[start : i+1] {
					value, source := d.Foreign, d.InstitutionSource
					if participant == 1 {
						value = d.Trust
					}
					if participant == 2 {
						value, source = d.Broker, d.BrokerSource
					}
					if value == nil || !d.HasPrice {
						w.MissingDates = append(w.MissingDates, d.Date)
					} else {
						sum += *value
					}
					if source != nil && !seen[*source] {
						seen[*source] = true
						w.Sources = append(w.Sources, *source)
					}
					w.Revision = max(w.Revision, d.Revision)
				}
				switch {
				case listed != "" && (listed > w.From || (i+1 < n && listed >= days[0].Date)):
					w.Status = "new_listing"
				case i+1 < n:
					w.Status = "insufficient_history"
				case len(w.MissingDates) > 0:
					w.Status = "missing_data"
				default:
					w.NetShares = Ptr(sum)
					if kind == "stock" && day.Issued != nil {
						w.Ratio = Ratio(sum, *day.Issued)
					}
					if kind != "stock" {
						w.Status = "not_applicable"
					} else if w.Ratio == nil {
						w.Status = "missing_shares"
					}
				}
				windows = append(windows, w)
			}
			if participant == 0 {
				point.Foreign = windows
			} else if participant == 1 {
				point.Trust = windows
			} else {
				point.Broker = windows
			}
		}
		result = append(result, point)
	}
	return result
}
