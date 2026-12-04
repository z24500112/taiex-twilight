package httpapi

import (
	"context"
	_ "embed"
	"encoding/json"
	"math"
	"net/http"
	"time"

	"twstock/internal/realtime"
)

//go:embed pine_tsmc_earnings_releases.json
var pineTSMCEarningsJSON []byte

//go:embed pine_tsmc_earnings_observations.json
var pineTSMCEarningsObservationsJSON []byte

//go:embed pine_tsmc_diluted_eps.json
var pineTSMCDilutedEPSJSON []byte

var pineTSMCEarnings []pineEventPoint
var pineTSMCStandardizedEarnings = parsePineTSMCStandardizedEarnings()

func init() {
	type observation struct {
		OpenTime  int64   `json:"open_time"`
		CloseTime int64   `json:"close_time"`
		Actual    float64 `json:"actual"`
	}
	var historical struct {
		Samples []observation `json:"samples"`
	}
	if err := json.Unmarshal(pineTSMCEarningsObservationsJSON, &historical); err != nil {
		panic(err)
	}
	byDay := make(map[string]observation, len(historical.Samples))
	for _, sample := range historical.Samples {
		day := time.UnixMilli(sample.OpenTime).In(realtime.Taipei).Format(time.DateOnly)
		last := time.UnixMilli(sample.CloseTime - 1).In(realtime.Taipei).Format(time.DateOnly)
		if _, duplicate := byDay[day]; duplicate || sample.OpenTime >= sample.CloseTime || day != last {
			panic("invalid TSMC Pine earnings observation: " + day)
		}
		byDay[day] = sample
	}

	var releases []struct {
		AnnouncementDate string    `json:"announcement_date"`
		AcceptedAt       time.Time `json:"accepted_at"`
		Actual           *float64  `json:"actual"`
	}
	if err := json.Unmarshal(pineTSMCEarningsJSON, &releases); err != nil {
		panic(err)
	}
	for _, release := range releases {
		day, err := time.ParseInLocation(time.DateOnly, release.AnnouncementDate, realtime.Taipei)
		if err != nil || release.Actual == nil || release.AcceptedAt.In(realtime.Taipei).Format(time.DateOnly) != release.AnnouncementDate {
			panic("invalid TSMC Pine earnings release: " + release.AnnouncementDate)
		}
		available := release.AcceptedAt.UnixMilli()
		// The report date is a historical daily lookahead anchor. The
		// independently verified SEC receipt governs actual availability.
		opening := day.Add(9 * time.Hour).UnixMilli()
		point := pineEventPoint{
			Time: available, AvailableAt: &available, Value: release.Actual, HistoricalOpenTime: &opening,
		}
		// The opening of a TradingView intraday observation is a merge anchor.
		// The issuer's amount and SEC receipt still govern availability.
		if sample, ok := byDay[release.AnnouncementDate]; ok {
			if sample.Actual != *release.Actual {
				panic("TSMC Pine earnings observation differs from the release: " + release.AnnouncementDate)
			}
			point.HistoricalIntradayTime = &sample.OpenTime
			delete(byDay, release.AnnouncementDate)
		}
		pineTSMCEarnings = append(pineTSMCEarnings, point)
	}
	if len(byDay) != 0 {
		panic("TSMC Pine earnings observation has no matching release")
	}
}

func parsePineTSMCStandardizedEarnings() []pineEventPoint {
	var filings []struct {
		Period           string    `json:"period"`
		AnnouncementDate string    `json:"announcement_date"`
		AcceptedAt       time.Time `json:"accepted_at"`
		Earnings         int64     `json:"earnings_thousands_twd"`
		DilutedShares    int64     `json:"diluted_weighted_shares_thousands"`
		Historical       time.Time `json:"historical_intraday"`
		Statement        string    `json:"statement"`
	}
	if err := json.Unmarshal(pineTSMCDilutedEPSJSON, &filings); err != nil {
		panic(err)
	}
	items := make([]pineEventPoint, 0, len(filings))
	for _, f := range filings {
		day, err := time.ParseInLocation(time.DateOnly, f.AnnouncementDate, realtime.Taipei)
		_, periodErr := time.Parse(time.DateOnly, f.Period)
		if err != nil || periodErr != nil || f.Period >= f.AnnouncementDate || f.Statement == "" || f.DilutedShares <= 0 ||
			f.Historical.In(realtime.Taipei).Format(time.DateOnly) != f.AnnouncementDate || f.AcceptedAt.Before(f.Historical) {
			panic("invalid TSMC diluted EPS filing: " + f.Period)
		}
		available := f.AcceptedAt.UnixMilli()
		if len(items) > 0 && items[len(items)-1].Time >= available {
			panic("TSMC diluted EPS filings are out of order: " + f.Period)
		}
		opening := day.Add(9 * time.Hour).UnixMilli()
		intraday := f.Historical.UnixMilli()
		// Both figures use thousands. Keep the four-decimal convention
		// verified for the historical EPS series.
		value := math.Round(1e4*float64(f.Earnings)/float64(f.DilutedShares)) / 1e4
		items = append(items, pineEventPoint{Time: available, AvailableAt: &available, Value: &value,
			HistoricalOpenTime: &opening, HistoricalIntradayTime: &intraday})
	}
	return items
}

func writePineTSMCEarnings(w http.ResponseWriter, end string, points []pineEventPoint, source string) {
	day, _ := time.ParseInLocation(time.DateOnly, end, realtime.Taipei)
	cutoff := min(day.AddDate(0, 0, 1).UnixMilli()-1, time.Now().UnixMilli())
	items := make([]pineEventPoint, 0, len(points))
	for _, point := range points {
		if point.Time <= cutoff {
			items = append(items, point)
		}
	}
	write(w, 200, map[string]any{"items": items, "dataset": source, "unit": "TWD/share"})
}

// pineEarningsBefore is an issuer's quarterly EPS dated as for every issuer
// (pineGenericEarningsRows), for the quarters announced before a time.
func (s *Server) pineEarningsBefore(ctx context.Context, code, end string, before int64) ([]pineEventPoint, error) {
	rows, err := s.S.DB.Query(ctx, pineGenericEarningsRows, code, end)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var points []pineEventPoint
	for rows.Next() {
		var stamp time.Time
		var value float64
		var day time.Time
		if err := rows.Scan(&stamp, &value, &day); err != nil {
			return nil, err
		}
		if stamp.UnixMilli() < before {
			points = append(points, pineEventPoint{Time: stamp.UnixMilli(), Value: &value})
		}
	}
	return points, rows.Err()
}
