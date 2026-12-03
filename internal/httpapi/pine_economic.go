package httpapi

import (
	_ "embed"
	"encoding/json"
	"net/http"
	"sort"
	"time"

	"twstock/internal/realtime"
)

//go:embed pine_economic_tw_rate.json
var pineTaiwanPolicyDecisionsJSON []byte

//go:embed pine_economic_us_rate.json
var pineUSPolicyDecisionsJSON []byte

//go:embed pine_economic_us_monthly.json
var pineUSMonthlyJSON []byte

//go:embed pine_economic_tw_monthly.json
var pineTWMonthlyJSON []byte

type pineEconomicFeed struct {
	source string
	unit   string
	points []pineEventPoint
}

var pineBuiltinEconomy = loadPineBuiltinEconomy()

func loadPineBuiltinEconomy() map[string]map[string]pineEconomicFeed {
	us := loadPineEconomicMonths(pineUSMonthlyJSON, "CPI", "NFP")
	tw := loadPineEconomicMonths(pineTWMonthlyJSON, "CPI", "IRYY", "UR")
	return map[string]map[string]pineEconomicFeed{
		"TW": {
			"INTR": {"中央銀行貨幣政策決議重貼現率", "percent", loadPinePolicyRates(pineTaiwanPolicyDecisionsJSON, true)},
			"CPI":  {"主計總處物價統計月報未季調總指數", "index", tw["CPI"]},
			"IRYY": {"主計總處物價統計月報消費者物價年增率", "percent", tw["IRYY"]},
			"UR":   {"主計總處人力資源調查戶籍人口季調失業率", "percent", tw["UR"]},
		},
		"US": {
			"INTR": {"聯準會 FOMC 聯邦基金利率目標區間上限", "percent", loadPinePolicyRates(pineUSPolicyDecisionsJSON, false)},
			"CPI":  {"美國勞工統計局 CPI-U 未季調總指數及 ALFRED 歷史版本", "index", us["CPI"]},
			"NFP":  {"美國勞工統計局季調後非農就業月變動及 ALFRED 歷史版本", "count", us["NFP"]},
		},
	}
}

func loadPineEconomicMonths(data []byte, fields ...string) map[string][]pineEventPoint {
	var monthly map[string][]pineEventPoint
	if err := json.Unmarshal(data, &monthly); err != nil {
		panic(err)
	}
	for _, field := range fields {
		points := monthly[field]
		if len(points) == 0 {
			panic("missing economic observation field: " + field)
		}
		for i, p := range points {
			if p.AvailableAt == nil || *p.AvailableAt <= p.Time ||
				(i > 0 && *p.AvailableAt < *points[i-1].AvailableAt) {
				panic("invalid economic observation revision: " + field)
			}
		}
	}
	return monthly
}

func loadPinePolicyRates(data []byte, datesOnly bool) []pineEventPoint {
	var decisions []struct {
		Date       string    `json:"date"`
		Rate       *float64  `json:"rate"`
		ReleasedAt time.Time `json:"released_at"`
	}
	if err := json.Unmarshal(data, &decisions); err != nil {
		panic(err)
	}
	points := make([]pineEventPoint, 0, len(decisions))
	for _, decision := range decisions {
		day, err := time.Parse(time.DateOnly, decision.Date)
		if err != nil || decision.Rate == nil {
			panic("invalid policy rate decision: " + decision.Date)
		}
		anchor := day.UnixMilli()
		if len(points) > 0 && points[len(points)-1].Time >= anchor {
			panic("policy rate decisions out of order: " + decision.Date)
		}
		// The native daily series opens at UTC midnight on the decision date.
		released := decision.ReleasedAt
		if datesOnly {
			// The Taiwan archive establishes the local date. The end of
			// that day is the conservative availability bound.
			localDate := time.Date(day.Year(), day.Month(), day.Day(), 0, 0, 0, 0, realtime.Taipei)
			released = localDate.AddDate(0, 0, 1).Add(-time.Millisecond)
		}
		if released.IsZero() || released.Format(time.DateOnly) != decision.Date || released.Before(day) {
			panic("invalid policy rate release time: " + decision.Date)
		}
		available := released.UnixMilli()
		points = append(points, pineEventPoint{Time: anchor, Value: decision.Rate, AvailableAt: &available})
	}
	return points
}

func writePineEconomicFeed(w http.ResponseWriter, end string, feed pineEconomicFeed) {
	day, _ := time.ParseInLocation(time.DateOnly, end, realtime.Taipei)
	cutoff := min(day.AddDate(0, 0, 1).UnixMilli()-1, time.Now().UnixMilli())
	published := make(map[int64]pineEventPoint)
	for _, point := range feed.points {
		if *point.AvailableAt > cutoff {
			break
		}
		published[point.Time] = point
	}
	items := make([]pineEventPoint, 0, len(published))
	for _, point := range published {
		if point.Value != nil {
			items = append(items, point)
		}
	}
	sort.Slice(items, func(i, j int) bool { return items[i].Time < items[j].Time })
	write(w, 200, map[string]any{"items": items, "dataset": feed.source, "unit": feed.unit})
}
