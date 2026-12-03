package httpapi

import (
	_ "embed"
	"encoding/json"
	"time"

	"twstock/internal/analysis"
	"twstock/internal/realtime"
)

// The archived exchange results account for ex-dividend, par changes and
// reductions within the stated window. Share terms are verified separately.
//
//go:embed pine_equity_actions.json
var pineEquityActionJSON []byte

//go:embed pine_equity_revisions.json
var pineEquityRevisionJSON []byte

//go:embed pine_equity_action_followup.json
var pineEquityFollowupJSON []byte

type pineEquityAction struct {
	Date, Kind   string
	Cash, Before float64
}

var pineEquityActionRegister struct {
	First, Last string
	Symbols     map[string][]pineEquityAction
}

var pineEquityHistoryFrom map[string]string
var pineEquityHistoryThrough = map[string]string{}
var pineCancelledEquityActions = map[string]map[string]int64{}
var pinePayoutSplitSymbols = map[string]bool{}
var pinePayoutCashDates = map[string]map[string]bool{}
var pineVerifiedPayoutJSON json.RawMessage

func init() {
	if err := json.Unmarshal(pineEquityActionJSON, &pineEquityActionRegister); err != nil {
		panic(err)
	}
	first, last := pineEquityActionRegister.First, pineEquityActionRegister.Last
	if !analysis.ValidDate(first) || !analysis.ValidDate(last) || first > last {
		panic("invalid window in exchange equity action register")
	}
	var followup struct {
		After, Through string
		Symbols        []string
	}
	if err := json.Unmarshal(pineEquityFollowupJSON, &followup); err != nil {
		panic(err)
	}
	if followup.After != last || !analysis.ValidDate(followup.Through) || followup.Through <= last {
		panic("discontinuous exchange equity action follow-up")
	}
	for _, symbol := range followup.Symbols {
		if _, known := pineEquityActionRegister.Symbols[symbol]; !known {
			panic("unknown symbol in exchange equity action follow-up")
		}
		pineEquityHistoryThrough[symbol] = followup.Through
	}
	var revisions struct {
		HistoryFrom       map[string]string             `json:"history_from"`
		HistoricalActions map[string][]pineEquityAction `json:"historical_actions"`
		Payouts           json.RawMessage               `json:"payouts"`
		Cancelled         []struct {
			Symbol, Date, Source string
			AnnouncedAt          time.Time `json:"announced_at"`
		}
	}
	if err := json.Unmarshal(pineEquityRevisionJSON, &revisions); err != nil {
		panic(err)
	}
	for symbol, day := range revisions.HistoryFrom {
		if _, known := pineEquityActionRegister.Symbols[symbol]; !known || !analysis.ValidDate(day) || day >= first {
			panic("invalid extension of exchange equity action history")
		}
	}
	pineEquityHistoryFrom = revisions.HistoryFrom
	for symbol, events := range revisions.HistoricalActions {
		if pineEquityHistoryFrom[symbol] == "" {
			panic("historical equity actions lack a covered range")
		}
		for _, event := range events {
			if event.Date >= first {
				panic("historical equity actions overlap the main register")
			}
		}
		pineEquityActionRegister.Symbols[symbol] = append(events, pineEquityActionRegister.Symbols[symbol]...)
	}
	for symbol, events := range pineEquityActionRegister.Symbols {
		if !pineCompanyKey.MatchString(symbol) {
			panic("invalid symbol in exchange equity action register")
		}
		effectiveFirst := first
		if extended := pineEquityHistoryFrom[symbol]; extended != "" {
			effectiveFirst = extended
		}
		previous := ""
		for _, event := range events {
			if !analysis.ValidDate(event.Date) || event.Date < effectiveFirst || event.Date > last || event.Date <= previous {
				panic("invalid date in exchange equity action register")
			}
			switch event.Kind {
			case "cash", "mixed":
				if event.Cash <= 0 || event.Before <= event.Cash {
					panic("invalid cash terms in exchange equity action register")
				}
			case "rights", "exchange":
				if event.Cash != 0 || event.Before != 0 {
					panic("unexpected cash terms in exchange equity action register")
				}
			default:
				panic("unknown event in exchange equity action register")
			}
			previous = event.Date
		}
	}
	for _, notice := range revisions.Cancelled {
		found := false
		for _, event := range pineEquityActionRegister.Symbols[notice.Symbol] {
			if event.Date == notice.Date && event.Kind == "rights" {
				found = true
				break
			}
		}
		if !found || notice.Source == "" || notice.AnnouncedAt.In(realtime.Taipei).Format(time.DateOnly) < notice.Date {
			panic("invalid cancellation in exchange equity action register")
		}
		if pineCancelledEquityActions[notice.Symbol] == nil {
			pineCancelledEquityActions[notice.Symbol] = map[string]int64{}
		}
		pineCancelledEquityActions[notice.Symbol][notice.Date] = notice.AnnouncedAt.UnixMilli()
	}
	var payouts []struct {
		Symbol, Scheduled, Date, Published, Source string
		SplitNumerator                             int     `json:"split_numerator"`
		SplitDenominator                           int     `json:"split_denominator"`
		DeferredSource                             string  `json:"deferred_source"`
		Gross                                      float64 `json:"gross"`
	}
	if err := json.Unmarshal(revisions.Payouts, &payouts); err != nil {
		panic(err)
	}
	pineVerifiedPayoutJSON = revisions.Payouts
	for _, payout := range payouts {
		pair := payout.SplitNumerator > 0 && payout.SplitDenominator > 0
		noPair := payout.SplitNumerator == 0 && payout.SplitDenominator == 0
		if !pineCompanyKey.MatchString(payout.Symbol) || !analysis.ValidDate(payout.Scheduled) || !analysis.ValidDate(payout.Date) ||
			!analysis.ValidDate(payout.Published) || payout.Published > payout.Scheduled || payout.Scheduled > payout.Date ||
			payout.Date != payout.Scheduled && payout.DeferredSource == "" || payout.Gross <= 0 || payout.Source == "" ||
			!(pair || noPair) || pinePayoutCashDates[payout.Symbol][payout.Date] {
			panic("invalid verified equity payout")
		}
		if pinePayoutCashDates[payout.Symbol] == nil {
			pinePayoutCashDates[payout.Symbol] = map[string]bool{}
		}
		pinePayoutCashDates[payout.Symbol][payout.Date] = true
		if pair {
			pinePayoutSplitSymbols[payout.Symbol] = true
		}
	}
}

func pineAnalysisCutoff(end string) int64 {
	until, _ := time.ParseInLocation(time.DateOnly, end, realtime.Taipei)
	return min(until.AddDate(0, 0, 1).UnixMilli()-1, time.Now().UnixMilli())
}

func pineActionCancelled(symbol, date string, cutoff int64) bool {
	stamp, ok := pineCancelledEquityActions[symbol][date]
	return ok && stamp <= cutoff
}

func pineCancelledActionDays(symbol string, cutoff int64) []string {
	days := make([]string, 0, len(pineCancelledEquityActions[symbol]))
	for date, announcedAt := range pineCancelledEquityActions[symbol] {
		if announcedAt <= cutoff {
			days = append(days, date)
		}
	}
	return days
}

func pineActionInWindow(date, from, end string, cutoff int64) bool {
	if date <= from || date > end {
		return false
	}
	when, _ := time.ParseInLocation("2006-01-02 15:04", date+" 09:00", realtime.Taipei)
	return when.UnixMilli() <= cutoff
}

func pineEquityHistoryWindow(symbol, from, end string) ([]pineEquityAction, bool) {
	events, known := pineEquityActionRegister.Symbols[symbol]
	first := pineEquityActionRegister.First
	if extension, ok := pineEquityHistoryFrom[symbol]; ok {
		first = extension
	}
	last := max(pineEquityActionRegister.Last, pineEquityHistoryThrough[symbol])
	return events, known && from >= first && end <= last
}

func pineArchivedEquityActions(symbol, from, end string, cutoff int64) ([]pineEquityAction, bool) {
	events, covers := pineEquityHistoryWindow(symbol, from, end)
	if !covers {
		return nil, false
	}
	active := make([]pineEquityAction, 0, len(events))
	for _, event := range events {
		if pineActionInWindow(event.Date, from, end, cutoff) && !pineActionCancelled(symbol, event.Date, cutoff) {
			active = append(active, event)
		}
	}
	return active, true
}

func pineHistoryWithoutShareActions(symbol, from, end string, cutoff int64) bool {
	events, covered := pineEquityHistoryWindow(symbol, from, end)
	if !covered {
		return false
	}
	for _, event := range events {
		if event.Kind != "cash" && event.Date >= from && event.Date <= end && !pineActionCancelled(symbol, event.Date, cutoff) {
			return false
		}
	}
	return true
}
