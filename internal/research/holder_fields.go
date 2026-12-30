package research

import (
	"encoding/json"
	"time"
	"twstock/internal/analysis"
)

func holderField(id string) bool {
	return id == "large_holder" || id == "large_holder1000" || id == "large_holder_change400" || id == "large_holder_change1000"
}

// holderWeeksOf are a stock's weeks of holdings in its records. A week rests
// on itself and the one before, so those up to a day are the first of all.
func holderWeeksOf(records []map[string]any) []analysis.HolderWeek {
	raw := []analysis.HolderRow{}
	for _, r := range records {
		if text(r["dataset"]) != "TaiwanStockHoldingSharesPer" {
			continue
		}
		body, _ := json.Marshal(r["payload"])
		var row analysis.HolderRow
		if json.Unmarshal(body, &row) != nil {
			continue
		}
		row.Date = text(r["date"])
		row.Revision = int64(number(r["revision"]))
		raw = append(raw, row)
	}
	return analysis.DeriveHolders(raw)
}

func (d dbSource) holderWeeks(records []map[string]any) []analysis.HolderWeek {
	return holderWeeksOf(records)
}

// holderWeeks are worked out once, of all the records the cache has.
func (c *screenCache) holderWeeks(records []map[string]any) []analysis.HolderWeek {
	if !c.recordsHeld {
		return holderWeeksOf(records)
	}
	if c.weeks == nil {
		c.weeks = holderWeeksOf(c.records.rows)
	}
	return c.weeks
}

// Screening is retrospective research by statistical date, not a claim about
// historical availability. These fields never enter the execution/backtest path.
func applyHolderFields(bars []Bar, weeks []analysis.HolderWeek) {
	i := -1
	verified := false
	for n := range bars {
		b := &bars[n]
		if b.FieldInfo == nil {
			b.FieldInfo = map[string]ChipFieldInfo{}
		}
		for i+1 < len(weeks) && weeks[i+1].Date <= b.Date {
			i++
		}
		for _, key := range []string{"large_holder", "large_holder1000", "large_holder_change400", "large_holder_change1000"} {
			info := ChipFieldInfo{Date: b.Date, Status: "missing_data", Reason: "截止日以前沒有持股分級週資料", Sources: []string{"集保持股分級統計"}, Algorithm: "tdcc-raw-units-v1", PublicationVerified: &verified, Note: "依統計日期對齊，歷史發布時間未驗證；僅供研究選股"}
			b.Values[key] = nil
			if i >= 0 {
				w := weeks[i]
				info.StatDate = w.Date
				info.Revision = w.Revision
				var v *float64
				switch key {
				case "large_holder":
					v = w.Ratio400
				case "large_holder1000":
					v = w.Ratio1000
				case "large_holder_change400":
					v = w.Change400
				case "large_holder_change1000":
					v = w.Change1000
				}
				if key == "large_holder_change400" || key == "large_holder_change1000" {
					if i > 0 {
						info.PreviousStatDate = weeks[i-1].Date
						info.Revision = max(info.Revision, weeks[i-1].Revision)
					}
					info.Reason = "本週或前一週必要級距／總股數缺漏，無法計算週增減"
				} else {
					info.Reason = "該統計週必要級距或集保總股數缺漏"
				}
				day, _ := time.Parse("2006-01-02", b.Date)
				week, _ := time.Parse("2006-01-02", w.Date)
				if day.Sub(week) > 14*24*time.Hour {
					info.Status = "stale"
					info.Reason = "最近持股統計距截止日超過14天，等待新週資料"
				} else if v != nil {
					b.Values[key] = *v
					info.Status = "complete"
					info.Reason = ""
				}
			}
			b.FieldInfo[key] = info
		}
	}
}
