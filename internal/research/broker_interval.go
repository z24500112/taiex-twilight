package research

import (
	"context"
	"fmt"
	"twstock/internal/analysis"
	"twstock/internal/store"
)

func intervalField(id string) (int, bool, bool) {
	for _, n := range chipPeriods {
		if id == fmt.Sprintf("broker_interval_lots%d", n) {
			return n, false, true
		}
		if id == fmt.Sprintf("broker_interval_capital%d", n) {
			return n, true, true
		}
	}
	return 0, false, false
}
func needsInterval(d Definition) bool {
	if needsWholeChips(d, true) {
		return true
	}
	for id := range NeededFields(d) {
		if _, _, ok := intervalField(id); ok {
			return true
		}
	}
	return false
}

func applyIntervalFields(bars []Bar, days []analysis.ChipDay, branches map[string]analysis.BranchDay, inst Instrument) {
	applyIntervalFieldsRounded(bars, days, branches, inst, false)
}

func applyIntervalFieldsRounded(bars []Bar, days []analysis.ChipDay, branches map[string]analysis.BranchDay, inst Instrument, whole bool) {
	index := map[string]int{}
	for i, b := range bars {
		index[b.Date] = i
	}
	for i, day := range days {
		j, ok := index[day.Date]
		if !ok {
			continue
		}
		b := &bars[j]
		if b.FieldInfo == nil {
			b.FieldInfo = map[string]ChipFieldInfo{}
		}
		for _, n := range chipPeriods {
			w := analysis.RankBrokerIntervalRounded(days, branches, inst.Kind, inst.Listed, i, n, whole)
			for _, capital := range []bool{false, true} {
				id := fmt.Sprintf("broker_interval_lots%d", n)
				v := w.NetShares
				status := w.Status
				if capital {
					id = fmt.Sprintf("broker_interval_capital%d", n)
					v = w.Ratio
				}
				if whole {
					id = wholeChipID("broker", n, capital)
				}
				b.Values[id] = nil
				if v != nil {
					value := *v
					if !capital {
						value /= 1000
						status = "complete"
					}
					b.Values[id] = value
				}
				info := ChipFieldInfo{Date: day.Date, From: w.From, Period: n, Status: status, Reason: chipReason(status, w.MissingDates), MissingDates: w.MissingDates, Issued: w.Issued, SharesDate: w.SharesDate, Sources: w.Sources, Revision: w.Revision, Algorithm: w.Algorithm, Ranking: &w}
				if whole {
					info.Rounding, info.SharesSource = w.Rounding, w.SharesSource
					info.Note = "分點每日買賣先取整張、跨日累計後重新排名；與圖表整張模式相同"
				}
				b.FieldInfo[id] = info
			}
		}
	}
}

func loadIntervalFields(ctx context.Context, s *store.Store, bars []Bar, days []analysis.ChipDay, inst Instrument) (map[string]analysis.BranchDay, error) {
	return loadIntervalFieldsRounded(ctx, dbSource{s}, bars, days, inst, false)
}

func loadIntervalFieldsRounded(ctx context.Context, src loadSource, bars []Bar, days []analysis.ChipDay, inst Instrument, whole bool) (map[string]analysis.BranchDay, error) {
	if len(days) == 0 {
		return map[string]analysis.BranchDay{}, nil
	}
	branches, err := src.branchDays(ctx, inst.Symbol, days[0].Date, days[len(days)-1].Date)
	if err == nil {
		applyIntervalFields(bars, days, branches, inst)
		if whole {
			applyIntervalFieldsRounded(bars, days, branches, inst, true)
		}
	}
	return branches, err
}
