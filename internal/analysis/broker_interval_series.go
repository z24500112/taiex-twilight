package analysis

import (
	"math"
	"slices"
	"sort"
)

// RankBrokerIntervalSeries is RankBrokerIntervalRounded for every day of days
// and each of periods: out[i][k] is the window of periods[k] days ending on
// days[i], equal field for field to RankBrokerIntervalRounded(days, detail,
// kind, listed, i, periods[k], wholeLots).
//
// Calling that once per day and period sums each window's branches again:
// for a stock's whole history and the chart's five periods every day's
// branches are added 66 times, half a minute for 2330 (user, 2026-12-19:
// the stock page's 近1日～近30日 showed slowly). Here each day's branches are
// totalled once and each period's window slides along the days, adding the
// newest day and taking out the one that left. Branch share counts are
// whole numbers, so the sums are exact either way; a stock with any other
// value falls back to summing each window.
func RankBrokerIntervalSeries(days []ChipDay, detail map[string]BranchDay, kind, listed string, periods []int, wholeLots bool) [][]BrokerInterval {
	out := make([][]BrokerInterval, len(days))
	type dayTotals struct {
		complete bool
		branches []BranchNet
	}
	totals := make([]dayTotals, len(days))
	whole := true
	for j, day := range days {
		data := detail[day.Date]
		if !data.Complete {
			continue
		}
		daily := map[string]BranchNet{}
		order := []string{}
		valid := true
		for _, b := range data.Branches {
			if b.Buy < 0 || b.Sell < 0 || math.IsNaN(b.Buy) || math.IsNaN(b.Sell) || math.IsInf(b.Buy, 0) || math.IsInf(b.Sell, 0) {
				valid = false
				break
			}
			v, seen := daily[b.ID]
			if !seen {
				order = append(order, b.ID)
			}
			v.ID, v.Name = b.ID, b.Name
			v.Buy += b.Buy
			v.Sell += b.Sell
			daily[b.ID] = v
		}
		if !valid {
			continue
		}
		list := make([]BranchNet, 0, len(order))
		for _, id := range order {
			b := daily[id]
			if wholeLots {
				b.Buy = math.Floor(b.Buy/1000) * 1000
				b.Sell = math.Floor(b.Sell/1000) * 1000
			}
			if b.Buy != math.Trunc(b.Buy) || b.Sell != math.Trunc(b.Sell) || math.Abs(b.Buy) > 1<<50 || math.Abs(b.Sell) > 1<<50 {
				whole = false
			}
			list = append(list, b)
		}
		totals[j] = dayTotals{complete: true, branches: list}
	}
	if !whole {
		for i := range days {
			out[i] = make([]BrokerInterval, len(periods))
			for k, n := range periods {
				out[i][k] = RankBrokerIntervalRounded(days, detail, kind, listed, i, n, wholeLots)
			}
		}
		return out
	}
	windows := make([]map[string]BranchNet, len(periods))
	for k := range windows {
		windows[k] = map[string]BranchNet{}
	}
	add := func(window map[string]BranchNet, branches []BranchNet, sign float64) {
		for _, b := range branches {
			v := window[b.ID]
			v.ID = b.ID
			if sign > 0 {
				// The newest day's name, as summing the window in order gives.
				v.Name = b.Name
			}
			v.Buy += sign * b.Buy
			v.Sell += sign * b.Sell
			if v.Buy == 0 && v.Sell == 0 {
				delete(window, b.ID)
				continue
			}
			window[b.ID] = v
		}
	}
	for i := range days {
		out[i] = make([]BrokerInterval, len(periods))
		for k, n := range periods {
			if n < 1 {
				out[i][k] = RankBrokerIntervalRounded(days, detail, kind, listed, i, n, wholeLots)
				continue
			}
			if totals[i].complete {
				add(windows[k], totals[i].branches, 1)
			}
			if old := i - n; old >= 0 && totals[old].complete {
				add(windows[k], totals[old].branches, -1)
			}
			out[i][k] = rankWindow(days, detail, kind, listed, i, n, wholeLots, windows[k])
		}
	}
	return out
}

// rankWindow is RankBrokerIntervalRounded given the window's branch totals.
func rankWindow(days []ChipDay, detail map[string]BranchDay, kind, listed string, end, n int, wholeLots bool, totals map[string]BranchNet) BrokerInterval {
	out := BrokerInterval{ChipWindow: ChipWindow{Period: n, Status: "insufficient_history", MissingDates: []string{}, Sources: []string{"TaiwanStockTradingDailyReport"}}, Algorithm: BrokerIntervalVersion, Buyers: []BranchNet{}, Sellers: []BranchNet{}}
	out.Rounding, out.VolumeBasis = "exact", "raw_shares"
	if wholeLots {
		out.Algorithm, out.Rounding, out.VolumeBasis = BrokerIntervalLotVersion, "daily_lots", "daily_whole_lots"
	}
	start := max(0, end-n+1)
	cutoff := days[end]
	out.From, out.To = days[start].Date, cutoff.Date
	out.Issued, out.SharesDate = cutoff.Issued, cutoff.SharesDate
	out.SharesSource = cutoff.SharesSource
	out.Revision = cutoff.Revision
	volume := 0.0
	validVolume := true
	for _, day := range days[start : end+1] {
		data := detail[day.Date]
		if data.Source != "" && data.Source != "FinMind" && !slices.Contains(out.Sources, data.Source) {
			out.Sources = append(out.Sources, data.Source)
		}
		out.Revision = max(out.Revision, max(day.Revision, data.Revision))
		if !data.Complete || !validBranches(data.Branches) {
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
	// The fifteen first in RankBrokerIntervalRounded's order, kept as they
	// come instead of sorting every branch: buyers by net down, sellers by
	// net up, ties by branch id.
	buyerFirst := func(a, b BranchNet) bool { return a.Net > b.Net || (a.Net == b.Net && a.ID < b.ID) }
	sellerFirst := func(a, b BranchNet) bool { return a.Net < b.Net || (a.Net == b.Net && a.ID < b.ID) }
	keep := func(top []BranchNet, b BranchNet, first func(a, b BranchNet) bool) []BranchNet {
		if len(top) == 15 && !first(b, top[14]) {
			return top
		}
		at := sort.Search(len(top), func(i int) bool { return first(b, top[i]) })
		if len(top) < 15 {
			top = append(top, BranchNet{})
		}
		copy(top[at+1:], top[at:len(top)-1])
		top[at] = b
		return top
	}
	for _, b := range totals {
		b.Net = b.Buy - b.Sell
		if b.Net > 0 {
			out.Buyers = keep(out.Buyers, b, buyerFirst)
		} else if b.Net < 0 {
			out.Sellers = keep(out.Sellers, b, sellerFirst)
		}
	}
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

// validBranches: a day whose branch rows are all finite and not negative.
func validBranches(branches []BranchNet) bool {
	for _, b := range branches {
		if b.Buy < 0 || b.Sell < 0 || math.IsNaN(b.Buy) || math.IsNaN(b.Sell) || math.IsInf(b.Buy, 0) || math.IsInf(b.Sell, 0) {
			return false
		}
	}
	return true
}
