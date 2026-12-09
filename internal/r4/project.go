package r4

import (
	"fmt"
	"sort"
)

// State codes of the main bottom state.
const (
	StateUndecided = 1 // 底部未定案
	StateReversal  = 2 // 價格反轉偏多
	StateRebreak   = 3 // 再破底警戒
	StateHold      = 4 // 底部守穩預判
)

var priority = map[int]int{StateReversal: 0, StateRebreak: 1, StateHold: 2}

// Notice is one issued bottom notice with its display life and outcomes.
type Notice struct {
	ID          string
	StateCode   int
	Date        string
	Index       int
	EventID     string
	LockedLow   float64 // closing low (states 2, 3) or intraday low (state 4)
	lockedLow   int64
	LockedDate  string
	LockedKind  string
	LateAtIssue bool

	IsDisplayed      bool
	DisplayEndDate   string
	DisplayEndReason string

	InEvaluation bool
	Primary      Outcome   // state 2
	OneBreak     Outcome   // state 3
	TwoBreak     Outcome   // state 3
	BreakDates   []string  // state 3, separated closing breaks
	Windows      []Outcome // state 4: 30, 60 and 100 trading days
}

// Outcome is a notice's verdict and the trading day it became known.
type Outcome struct {
	Status  string
	Index   int // -1 while pending
	Days    int // trading days from issue; windows carry their horizon here too
	Horizon int
}

// projected is the main state of one day (reference: project_states project).
type projected struct {
	code   int // 0 without a main state
	scope  string
	source *Notice
	// start is the first day of the current main state: the day its code,
	// notice or wave last changed.
	start string
	// breaks counts the separated closing breaks seen since a rebreak
	// warning was issued (state 3 only).
	breaks   int
	deferEnd bool
}

const (
	scopeMonitoring  = "monitoring"
	scopeTargetToday = "target_completed_today"
	scopeHold        = "hold_tracking"
	scopeCompleted   = "completed"
	scopeNone        = "no_qualifying_decline"
)

func (e *engine) notices(reversals, rebreaks []*signal, holds []*holdNotice) []*Notice {
	var out []*Notice
	closing := func(code int, s *signal) *Notice {
		return &Notice{ID: s.id, StateCode: code, Date: e.rows[s.index].Date, Index: s.index, EventID: s.eventID,
			LockedLow: e.rows[s.lockedLowIdx].Close, lockedLow: s.lockedLow, LockedDate: e.rows[s.lockedLowIdx].Date,
			LockedKind: "收盤低點", LateAtIssue: code == StateReversal && e.obs[s.index].targetToday}
	}
	for _, s := range reversals {
		out = append(out, closing(StateReversal, s))
	}
	for _, s := range rebreaks {
		out = append(out, closing(StateRebreak, s))
	}
	for _, h := range holds {
		out = append(out, &Notice{ID: h.id, StateCode: StateHold, Date: e.rows[h.index].Date, Index: h.index,
			EventID: h.eventID, LockedLow: e.rows[h.lowIndex].Low, lockedLow: e.lows[h.lowIndex],
			LockedDate: e.rows[h.lowIndex].Date, LockedKind: "盤中低點"})
	}
	sort.SliceStable(out, func(a, b int) bool {
		x, y := out[a], out[b]
		if x.Index != y.Index {
			return x.Index < y.Index
		}
		if priority[x.StateCode] != priority[y.StateCode] {
			return priority[x.StateCode] < priority[y.StateCode]
		}
		return x.ID < y.ID
	})
	return out
}

// project keeps one main state a day. Each day first applies today's price to
// the active notice (a broken floor, the wave's target, the 100-day hold
// limit), then lets the day's new notices replace it, a reversal before a
// rebreak before a hold clue. A reversal whose wave reaches its target stays
// shown for that day and ends after the close.
func (e *engine) project(notices []*Notice) []projected {
	byDay := map[int][]*Notice{}
	for _, n := range notices {
		byDay[n.Index] = append(byDay[n.Index], n)
	}
	out := make([]projected, len(e.rows))
	var active *Notice
	// tracker follows separated breaks below a rebreak warning's locked low.
	const waitFirst, downLeg, armed = 0, 1, 2
	var phase, breaks int
	var level, legLow int64
	signature, start := "", ""
	end := func(i int, reason string) {
		active.DisplayEndDate, active.DisplayEndReason = e.rows[i].Date, reason
		active = nil
	}
	for i := range e.rows {
		o := e.obs[i]
		deferEnd := false
		if active != nil && o.newEvent && active.EventID != o.eventID {
			end(i, "new_mother")
		}
		if active != nil {
			switch active.StateCode {
			case StateReversal:
				if e.c[i] < active.lockedLow {
					end(i, "closing_floor_broken")
				} else if o.eventID == active.EventID && o.targetToday {
					deferEnd = true
				}
			case StateRebreak:
				if i > active.Index {
					x := e.c[i]
					switch {
					case phase == waitFirst && x < level:
						phase, breaks, legLow = downLeg, 1, x
					case phase == downLeg:
						if x < legLow {
							legLow = x
						} else if 100*x >= 102*legLow {
							phase, level = armed, legLow
						}
					case phase == armed && x < level:
						phase, breaks, legLow = downLeg, breaks+1, x
					}
				}
				if o.eventID == active.EventID && o.targetToday {
					end(i, "mother_target_complete")
				}
			case StateHold:
				if e.lows[i] < active.lockedLow {
					end(i, "intraday_floor_broken")
				} else if i-active.Index >= 100 {
					end(i, "hold_100_complete")
				}
			}
		}
		var winner *Notice
		for _, n := range byDay[i] { // already in priority order
			if !n.LateAtIssue {
				winner = n
				break
			}
		}
		if winner != nil {
			if active != nil {
				end(i, "replaced_by_new_notice")
			}
			active, deferEnd = winner, false
			winner.IsDisplayed = true
			if winner.StateCode == StateRebreak {
				phase, breaks, level = waitFirst, 0, winner.lockedLow
			}
		}
		var p projected
		switch {
		case active != nil:
			p = projected{code: active.StateCode, scope: scopeMonitoring, source: active}
			if active.StateCode == StateHold && !o.eligible {
				p.scope = scopeHold
			} else if deferEnd {
				p.scope = scopeTargetToday
			}
		case o.targetToday || o.observedTarget:
			p.scope = scopeCompleted
		case o.eligible:
			p = projected{code: StateUndecided, scope: scopeMonitoring}
		default:
			p.scope = scopeNone
		}
		source := ""
		if p.source != nil {
			source = p.source.ID
		}
		if sig := fmt.Sprint(p.code, "|", source, "|", o.eventID); sig != signature {
			signature, start = sig, e.rows[i].Date
		}
		p.start, p.deferEnd = start, deferEnd
		if p.code == StateRebreak {
			p.breaks = breaks
		}
		out[i] = p
		if deferEnd {
			end(i, "target_complete_after_close")
		}
	}
	return out
}

// judge attaches each notice's outcomes (reference: replay_v17
// attach_outcomes). A reversal succeeds when a later close reaches 115% of
// its locked low and fails on a close strictly below it. A rebreak counts
// strict closes below the locked low until the wave completes; a second
// break needs a 2% rebound off the first leg's low in between. A hold clue
// fails on an intraday low strictly below its locked low within 30, 60 or
// 100 trading days.
func (e *engine) judge(notices []*Notice) {
	last := len(e.rows) - 1
	at := func(status string, issue, j int) Outcome {
		if j < 0 {
			return Outcome{Status: status, Index: -1}
		}
		return Outcome{Status: status, Index: j, Days: j - issue}
	}
	for _, n := range notices {
		m := e.mothers[n.EventID]
		n.InEvaluation = m.crossDate >= EvaluationStart
		i := n.Index
		switch n.StateCode {
		case StateReversal:
			n.Primary = at("pending", i, -1)
			if n.LateAtIssue {
				n.Primary = at("late", i, i)
				break
			}
			for j := i + 1; j <= last; j++ {
				if e.c[j] < n.lockedLow {
					n.Primary = at("failure", i, j)
					break
				}
				if 100*e.c[j] >= 115*n.lockedLow {
					n.Primary = at("success", i, j)
					break
				}
			}
		case StateRebreak:
			finished := m.targetIndex >= 0
			stop := last
			if finished {
				stop = m.targetIndex
			}
			verdict := func(j int) Outcome {
				switch {
				case j >= 0:
					return at("success", i, j)
				case finished:
					return at("failure", i, stop)
				}
				return at("pending", i, -1)
			}
			first := -1
			for j := i + 1; j <= stop; j++ {
				if e.c[j] < n.lockedLow {
					first = j
					break
				}
			}
			n.OneBreak = verdict(first)
			const waitFirst, downLeg, armed = 0, 1, 2
			phase, level, legLow := waitFirst, n.lockedLow, int64(0)
			var breaks []int
			for j := i + 1; j <= stop; j++ {
				x := e.c[j]
				switch {
				case phase == waitFirst && x < level:
					breaks, phase, legLow = append(breaks, j), downLeg, x
				case phase == downLeg:
					if x < legLow {
						legLow = x
					} else if 100*x >= 102*legLow {
						phase, level = armed, legLow
					}
				case phase == armed && x < level:
					breaks, phase, legLow = append(breaks, j), downLeg, x
				}
			}
			second := -1
			if len(breaks) >= 2 {
				second = breaks[1]
			}
			n.TwoBreak = verdict(second)
			n.BreakDates = make([]string, len(breaks))
			for k, j := range breaks {
				n.BreakDates[k] = e.rows[j].Date
			}
		case StateHold:
			available := last - i
			for _, h := range []int{30, 60, 100} {
				first := -1
				for j := i + 1; j <= min(i+h, last); j++ {
					if e.lows[j] < n.lockedLow {
						first = j
						break
					}
				}
				var w Outcome
				switch {
				case first >= 0:
					w = at("failure", i, first)
				case available >= h:
					w = at("success", i, i+h)
				default:
					w = at("pending", i, -1)
				}
				w.Horizon = h
				n.Windows = append(n.Windows, w)
			}
		}
	}
}
