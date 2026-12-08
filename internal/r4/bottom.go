package r4

import "fmt"

// signal is a notice of one bottom model, locked at the wave's closing low
// known on its issue day.
type signal struct {
	id           string
	index        int
	eventID      string
	lowVersionID string
	lockedLow    int64
	lockedLowIdx int
	status       string // pending, success, failure_new_low, late_at_target
	outcomeIndex int
}

type signalDay struct {
	candidateOn bool
	activeIndex int // issue index of the active notice, -1 without one
}

type signalRun struct {
	days    []signalDay
	notices []*signal
}

// runSignals issues at most one notice per closing-low version when the
// model's condition holds, and follows it until a close breaks the locked
// low or the wave reaches its 15% target (reference: replay_v7 simulate).
func (e *engine) runSignals(model string, condition func(int) tri) (*signalRun, error) {
	run := &signalRun{days: make([]signalDay, len(e.rows))}
	notified := map[string]bool{}
	var active *signal
	for i, o := range e.obs {
		if active != nil {
			if active.eventID != o.eventID {
				return nil, fmt.Errorf("%s：%s 提醒跨越母波", e.rows[i].Date, active.id)
			}
			if e.c[i] < active.lockedLow {
				active.status, active.outcomeIndex, active = "failure_new_low", i, nil
			} else if o.targetToday {
				if active.lowVersionID != o.lowVersionID {
					return nil, fmt.Errorf("%s：%s 達標時低點版本不一致", e.rows[i].Date, active.id)
				}
				active.status, active.outcomeIndex, active = "success", i, nil
			}
		}
		if condition(i) == yes && !notified[o.lowVersionID] {
			notified[o.lowVersionID] = true
			n := &signal{id: model + "_" + e.rows[i].Date, index: i, eventID: o.eventID,
				lowVersionID: o.lowVersionID, lockedLow: o.knownLow, lockedLowIdx: o.knownLowIndex,
				status: "pending", outcomeIndex: -1}
			run.notices = append(run.notices, n)
			if o.targetToday {
				n.status, n.outcomeIndex = "late_at_target", i
			} else {
				if active != nil {
					return nil, fmt.Errorf("%s：%s 提醒重疊", e.rows[i].Date, model)
				}
				active = n
			}
		}
		run.days[i] = signalDay{candidateOn: active != nil, activeIndex: -1}
		if active != nil {
			run.days[i].activeIndex = active.index
		}
	}
	for _, n := range run.notices {
		m := e.mothers[n.eventID]
		ok := n.index > n.lockedLowIdx
		switch n.status {
		case "success":
			ok = ok && m.lowIndex < n.index && n.index < m.targetIndex
		case "late_at_target":
			ok = ok && n.index == m.targetIndex
		}
		if !ok {
			return nil, fmt.Errorf("%s 提醒結果不一致", n.id)
		}
	}
	return run, nil
}

// signalReady holds when the wave is open and today's close is above its
// known closing low on a later day (reference: replay_v7 condition).
func (e *engine) signalReady(i int) bool {
	o := e.obs[i]
	return o.eligible && o.knownLowIndex >= 0 && i > o.knownLowIndex && e.c[i] > o.knownLow
}

// earlyRebound: a close above the prior three closes and the five-day
// average, at least 2% above the closing low.
func (e *engine) earlyRebound(i int) tri {
	if !e.signalReady(i) {
		return no
	}
	return e.obs[i].priceP
}

// higherLowConfirmed: a higher low followed by a close above the rally high,
// above the five-day average and at least 2% off the low.
func (e *engine) higherLowConfirmed(i int) tri {
	if !e.signalReady(i) {
		return no
	}
	o := e.obs[i]
	return all(truth(o.higherLow), e.days[i].aboveMA5, o.bounce2)
}

// bareHigherLow is the formal reversal: a higher closing low, then a close
// strictly above the rally's highest close (reference: replay_v14 bare_h).
func (e *engine) bareHigherLow(i int) tri {
	if !e.signalReady(i) {
		return no
	}
	return truth(e.obs[i].higherLow)
}

// rebreakWarnings issue a rebreak warning on the third trading day after an
// early-rebound notice that is still active, unless a higher-low
// confirmation of the same low version came first (reference: replay_v9
// risk_run, model p3_no_h).
func (e *engine) rebreakWarnings(price, confirmed *signalRun) []*signal {
	var out []*signal
	for _, n := range price.notices {
		i := n.index + 3
		if i >= len(e.rows) {
			continue
		}
		d := price.days[i]
		if !d.candidateOn || d.activeIndex != n.index {
			continue
		}
		replaced := false
		for _, h := range confirmed.notices {
			if h.lowVersionID == n.lowVersionID && h.index <= i {
				replaced = true
				break
			}
		}
		if replaced {
			continue
		}
		out = append(out, &signal{id: "p3_no_h_" + e.rows[i].Date, index: i, eventID: n.eventID,
			lowVersionID: n.lowVersionID, lockedLow: n.lockedLow, lockedLowIdx: n.lockedLowIdx,
			status: "pending", outcomeIndex: -1})
	}
	return out
}

// holdDay is the support-holding condition of one day (reference:
// replay_v14 hold_features).
type holdDay struct {
	raw         tri
	intradayLow int // index of the wave's known intraday low, -1 without one
	versionID   string
}

type holdNotice struct {
	id       string
	index    int
	eventID  string
	lowIndex int // locked intraday low
}

// holdClues issue a support-holding clue when the wave is open, the early
// rebound holds, today is not a new intraday low, gross short interest is
// below five days ago and the five-day cash sum is positive or better than
// the previous five days. One clue per intraday-low version.
func (e *engine) holdClues() ([]holdDay, []*holdNotice) {
	days := make([]holdDay, len(e.rows))
	intraday := map[string]int{}
	used := map[string]bool{}
	var notices []*holdNotice
	for i, r := range e.rows {
		o := e.obs[i]
		if o.eventID != "" {
			if j, ok := intraday[o.eventID]; !ok {
				best := o.mother.peakIndex
				for k := best + 1; k <= i; k++ {
					if e.lows[k] < e.lows[best] {
						best = k
					}
				}
				intraday[o.eventID] = best
			} else if e.lows[i] < e.lows[j] {
				intraday[o.eventID] = i
			}
		}
		j, known := intraday[o.eventID]
		if o.eventID == "" {
			known = false
		}
		cash5 := e.days[i].cash5
		var previous *int64
		if i >= 5 {
			previous = e.days[i-5].cash5
		}
		cover, cash := unknown, unknown
		if i >= 5 && r.ShortOI != nil && e.rows[i-5].ShortOI != nil {
			cover = truth(*r.ShortOI-*e.rows[i-5].ShortOI < 0)
		}
		if cash5 != nil && previous != nil {
			cash = truth(*cash5 > 0 || *cash5 > *previous)
		}
		eligible := o.eligible && !o.targetToday
		stable := known && j < i
		d := holdDay{raw: all(truth(eligible), e.earlyRebound(i), truth(stable), cover, cash), intradayLow: -1}
		if known {
			d.intradayLow = j
			d.versionID = o.eventID + "_I_" + e.rows[j].Date
		}
		days[i] = d
		if d.raw == yes && !used[d.versionID] {
			used[d.versionID] = true
			notices = append(notices, &holdNotice{id: "hold_" + r.Date, index: i, eventID: o.eventID, lowIndex: j})
		}
	}
	return days, notices
}
