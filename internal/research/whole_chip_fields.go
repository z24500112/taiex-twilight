package research

import (
	"fmt"
	"twstock/internal/analysis"
)

func wholeChipID(actor string, n int, capital bool) string {
	if actor == "broker" {
		actor = "broker_interval"
	}
	metric := "lots"
	if capital {
		metric = "capital"
	}
	return fmt.Sprintf("%s_whole_%s%d", actor, metric, n)
}

func wholeChipFieldByID(id string) (chipField, bool) {
	for _, actor := range []string{"foreign", "trust", "broker"} {
		for _, n := range chipPeriods {
			for _, capital := range []bool{false, true} {
				if id == wholeChipID(actor, n, capital) {
					return chipField{actor, n, capital}, true
				}
			}
		}
	}
	return chipField{}, false
}

func needsWholeChips(d Definition, broker bool) bool {
	for id := range NeededFields(d) {
		if f, ok := wholeChipFieldByID(id); ok && (f.Participant == "broker") == broker {
			return true
		}
	}
	return false
}

// Reuse chart rounding before window aggregation. Never round an exact period
// result, infer buy/sell sides from net shares, or overwrite the exact fields.
func applyWholeInstitutionFields(bars []Bar, days []analysis.ChipDay, inst Instrument) {
	index := map[string]*Bar{}
	for i := range bars {
		index[bars[i].Date] = &bars[i]
	}
	for _, p := range analysis.DeriveChipHistoryPeriods(analysis.InstitutionDisplayDays(days, true, true), inst.Kind, inst.Listed, chipPeriods) {
		b := index[p.Date]
		if b == nil {
			continue
		}
		if b.FieldInfo == nil {
			b.FieldInfo = map[string]ChipFieldInfo{}
		}
		for _, actor := range []struct {
			name    string
			windows []analysis.ChipWindow
		}{{"foreign", p.Foreign}, {"trust", p.Trust}} {
			for _, w := range actor.windows {
				for _, capital := range []bool{false, true} {
					id := wholeChipID(actor.name, w.Period, capital)
					v, status := w.NetShares, w.Status
					if capital {
						v = w.Ratio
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
					info := ChipFieldInfo{Date: p.Date, From: w.From, Period: w.Period, Status: status, Reason: chipReason(status, w.MissingDates), MissingDates: w.MissingDates, Sources: w.Sources, Revision: w.Revision, Algorithm: analysis.InstitutionLotVersion, Rounding: "daily_lots", Note: "每日買進、賣出各自捨去不足一張後累計；與圖表整張模式相同"}
					if capital {
						info.Issued, info.SharesDate, info.SharesSource = p.Issued, p.SharesDate, p.SharesSource
					}
					b.FieldInfo[id] = info
				}
			}
		}
	}
}
