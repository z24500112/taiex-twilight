package research

import (
	"fmt"
	"math"
)

const ChartVolumeAlgorithm = "chart-volume-inclusive-v1"

func chartVolumePeriod(id string) int {
	switch id {
	case "volume_sma5_pct", "volume_sma5_lots":
		return 5
	case "volume_sma20_lots":
		return 20
	}
	return 0
}

// Mirrors web/src/volume.ts, independent of price validity and the legacy
// prior-period volume ratio. Each session keeps its own inclusive volume window.
// Only completed bars are eligible for research signals.
func applyChartVolume(bars []Bar, want *wanted) {
	type observation struct {
		volume   float64
		key      string
		revision int64
	}
	states := map[string][]observation{}
	for i := range bars {
		b := &bars[i]
		if b.Values == nil {
			b.Values = map[string]any{}
		}
		if b.FieldInfo == nil {
			b.FieldInfo = map[string]ChipFieldInfo{}
		}
		session := b.Session
		if session == "" {
			session = "regular"
		}
		window := states[session]
		if b.VolumeGap {
			window = nil
		}
		missing := b.VolumeMissing || math.IsNaN(b.Volume) || math.IsInf(b.Volume, 0) || b.Volume < 0
		// The daily chart omits officially documented suspension days entirely.
		// Their absence is not an unconfirmed feed gap and never becomes zero volume.
		suspended := b.VolumeMissing && b.Session == "" && b.Values["suspended"] == true
		if missing {
			if !suspended {
				window = nil
			}
		} else if !b.Forming {
			window = append(window, observation{b.Volume, b.Key, b.Revision})
			if len(window) > 20 {
				window = window[len(window)-20:]
			}
		}
		states[session] = window
		for _, id := range []string{"volume_sma5_pct", "volume_sma5_lots", "volume_sma20_lots"} {
			delete(b.Values, id)
			if !want.has(i, id) {
				continue
			}
			n := chartVolumePeriod(id)
			info := ChipFieldInfo{Date: b.Key, Period: n, Status: "insufficient_history", Reason: fmt.Sprintf("未滿%d根有效成交量（含當根）", n), MissingDates: []string{}, Sources: []string{"正式行情"}, Algorithm: ChartVolumeAlgorithm, Note: "包含當根成交量；缺漏不補零"}
			if b.Session != "" {
				info.Sources = []string{"官方分鐘資料"}
			}
			switch {
			case missing:
				info.Status, info.Reason = "missing_data", "當根成交量缺漏"
				info.MissingDates = []string{b.Key}
				if suspended {
					info.Reason = "官方停牌期間，無當日成交量"
				}
			case b.Forming:
				info.Status, info.Reason = "incomplete", "K棒尚未完成，不能用於選股或策略訊號"
			case len(window) >= n:
				span := window[len(window)-n:]
				info.From = span[0].key
				sum := 0.0
				for _, v := range span {
					sum += v.volume
					if v.revision > info.Revision {
						info.Revision = v.revision
					}
				}
				avg := sum / float64(n)
				info.Status, info.Reason = "complete", ""
				if id == "volume_sma5_pct" {
					if avg == 0 {
						info.Status, info.Reason = "zero_denominator", "五期平均成交量為零"
					} else {
						b.Values[id] = b.Volume / avg
					}
				} else {
					b.Values[id] = avg / 1000
				}
			}
			b.FieldInfo[id] = info
		}
	}
}
