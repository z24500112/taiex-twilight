package analysis

import (
	"math"
	"slices"
	"sort"
)

const BrokerIntervalVersion = "broker-interval-top15-v1"
const BrokerIntervalLotVersion = "broker-interval-daily-lots-v1"

type BranchNet struct {
	ID   string  `json:"id"`
	Name string  `json:"name"`
	Buy  float64 `json:"buy"`
	Sell float64 `json:"sell"`
	Net  float64 `json:"net"`
}
type BranchDay struct {
	Source   string      `json:"source,omitempty"`
	Date     string      `json:"date"`
	Complete bool        `json:"complete"`
	Revision int64       `json:"revision"`
	Branches []BranchNet `json:"branches"`
}
type BrokerInterval struct {
	ChipWindow
	To            string      `json:"to"`
	Algorithm     string      `json:"algorithm"`
	Issued        *float64    `json:"issued_shares"`
	SharesDate    *string     `json:"shares_date"`
	SharesSource  *string     `json:"shares_source"`
	Rounding      string      `json:"rounding"`
	VolumeBasis   string      `json:"volume_basis"`
	Volume        *float64    `json:"volume"`
	Concentration *float64    `json:"concentration"`
	Buyers        []BranchNet `json:"buyers"`
	Sellers       []BranchNet `json:"sellers"`
}

// Rank the whole window, never the sum of daily rankings. Calendar includes gaps.
func RankBrokerInterval(days []ChipDay, detail map[string]BranchDay, kind, listed string, end, n int) BrokerInterval {
	return RankBrokerIntervalRounded(days, detail, kind, listed, end, n, false)
}

// Whole lots are a chart comparison mode. Aggregate a branch's entire day first,
// floor its buy/sell sides independently, then aggregate and rank the window.
// The original entry point remains exact for saved strategies and the SOP.
func RankBrokerIntervalRounded(days []ChipDay, detail map[string]BranchDay, kind, listed string, end, n int, wholeLots bool) BrokerInterval {
	out := BrokerInterval{ChipWindow: ChipWindow{Period: n, Status: "insufficient_history", MissingDates: []string{}, Sources: []string{"TaiwanStockTradingDailyReport"}}, Algorithm: BrokerIntervalVersion, Buyers: []BranchNet{}, Sellers: []BranchNet{}}
	out.Rounding, out.VolumeBasis = "exact", "raw_shares"
	if wholeLots {
		out.Algorithm, out.Rounding, out.VolumeBasis = BrokerIntervalLotVersion, "daily_lots", "daily_whole_lots"
	}
	if end < 0 || end >= len(days) || n < 1 {
		return out
	}
	start := max(0, end-n+1)
	cutoff := days[end]
	out.From, out.To = days[start].Date, cutoff.Date
	out.Issued, out.SharesDate = cutoff.Issued, cutoff.SharesDate
	out.SharesSource = cutoff.SharesSource
	out.Revision = cutoff.Revision
	totals := map[string]BranchNet{}
	volume := 0.0
	validVolume := true
	for _, day := range days[start : end+1] {
		data := detail[day.Date]
		if data.Source != "" && data.Source != "FinMind" && !slices.Contains(out.Sources, data.Source) {
			out.Sources = append(out.Sources, data.Source)
		}
		out.Revision = max(out.Revision, max(day.Revision, data.Revision))
		if !data.Complete {
			out.MissingDates = append(out.MissingDates, day.Date)
			continue
		}
		daily := map[string]BranchNet{}
		valid := true
		for _, b := range data.Branches {
			if b.Buy < 0 || b.Sell < 0 || math.IsNaN(b.Buy) || math.IsNaN(b.Sell) || math.IsInf(b.Buy, 0) || math.IsInf(b.Sell, 0) {
				valid = false
				break
			}
			v := daily[b.ID]
			v.ID, v.Name = b.ID, b.Name
			v.Buy += b.Buy
			v.Sell += b.Sell
			daily[b.ID] = v
		}
		if !valid {
			out.MissingDates = append(out.MissingDates, day.Date)
			continue
		}
		if !day.HasPrice || day.Volume == nil {
			validVolume = false
		} else {
			v := *day.Volume
			if wholeLots {
				v = math.Floor(v/1000) * 1000
			}
			volume += v
		}
		for _, b := range daily {
			if wholeLots {
				b.Buy = math.Floor(b.Buy/1000) * 1000
				b.Sell = math.Floor(b.Sell/1000) * 1000
			}
			v := totals[b.ID]
			v.ID = b.ID
			v.Name = b.Name
			v.Buy += b.Buy
			v.Sell += b.Sell
			v.Net = v.Buy - v.Sell
			totals[b.ID] = v
		}
	}
	if listed != "" && (listed > out.From || (end+1 < n && listed >= days[0].Date)) {
		out.Status = "new_listing"
		return out
	}
	if end+1 < n {
		return out
	}
	if len(out.MissingDates) > 0 {
		out.Status = "missing_data"
		return out
	}
	for _, b := range totals {
		if b.Net > 0 {
			out.Buyers = append(out.Buyers, b)
		} else if b.Net < 0 {
			out.Sellers = append(out.Sellers, b)
		}
	}
	sort.Slice(out.Buyers, func(i, j int) bool {
		a, b := out.Buyers[i], out.Buyers[j]
		if a.Net == b.Net {
			return a.ID < b.ID
		}
		return a.Net > b.Net
	})
	sort.Slice(out.Sellers, func(i, j int) bool {
		a, b := out.Sellers[i], out.Sellers[j]
		if a.Net == b.Net {
			return a.ID < b.ID
		}
		return a.Net < b.Net
	})
	out.Buyers = out.Buyers[:min(15, len(out.Buyers))]
	out.Sellers = out.Sellers[:min(15, len(out.Sellers))]
	net := 0.0
	for _, b := range out.Buyers {
		net += b.Net
	}
	for _, b := range out.Sellers {
		net += b.Net
	}
	out.NetShares = Ptr(net)
	out.Status = "complete"
	if validVolume {
		out.Volume = Ptr(volume)
		out.Concentration = Ratio(net, volume)
	}
	if kind != "stock" {
		out.Status = "not_applicable"
	} else if cutoff.Issued == nil || *cutoff.Issued <= 0 {
		out.Status = "missing_shares"
	} else {
		out.Ratio = Ratio(net, *cutoff.Issued)
	}
	return out
}
