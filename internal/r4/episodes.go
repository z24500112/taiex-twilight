package r4

import "fmt"

// waveDay is the phase of the 15% decline tracker on one day (reference:
// replay_v2 episodes). A wave starts when a close is at least 15% below the
// running peak and resets when a close is strictly more than 15% above the
// trough; the reset day becomes the new peak.
type waveDay struct {
	down    bool
	peak    int
	eventID string
}

// waveEvent is one 15% decline of the wave tracker: its peak, the first
// close at least 15% below it, the lowest close so far and the reset.
type waveEvent struct {
	id                         string
	peak, cross, trough, reset int // reset is -1 while the decline lasts
}

func declineWaves(rows []Row, c []int64) ([]waveDay, []*waveEvent) {
	out := make([]waveDay, len(rows))
	var events []*waveEvent
	var current *waveEvent
	down, peak, low, event := false, 0, -1, ""
	for i, x := range c {
		if !down {
			if x > c[peak] {
				peak = i
			}
			if x*100 <= c[peak]*85 {
				down, low = true, i
				event = rows[peak].Date + "__" + rows[i].Date
				current = &waveEvent{id: event, peak: peak, cross: i, trough: i, reset: -1}
				events = append(events, current)
			}
		} else {
			if x < c[low] {
				low = i
				current.trough = i
			}
			if x*100 > c[low]*115 {
				current.reset = i
				down, peak, low, event, current = false, i, -1, "", nil
			}
		}
		out[i] = waveDay{down, peak, event}
	}
	return out, events
}

// mother is one qualifying decline ("母波"). Its closing low runs down until
// a close reaches 115% of it, which completes the wave.
type mother struct {
	id                    string
	peakIndex, crossIndex int
	peakDate, crossDate   string
	lowIndex              int
	low                   int64
	targetIndex           int // -1 until the 15% rebound
	versions              int
}

// observation is the causal state of the current wave on one day (reference:
// replay_v7 prepare).
type observation struct {
	mother         *mother
	eventID        string
	newEvent       bool
	knownLowIndex  int // -1 without a wave
	knownLow       int64
	lowVersionID   string
	eligible       bool
	targetToday    bool
	observedTarget bool
	higherLow      bool
	bounce2        tri
	priceP         tri
}

const (
	waitUp = iota
	rally
	pullback
)

func observe(rows []Row, c []int64, waves []waveDay, days []dayFeature) ([]observation, map[string]*mother, error) {
	out := make([]observation, len(rows))
	mothers := map[string]*mother{}
	var current *mother
	version := ""
	stage := waitUp
	var b, l2 int64
	hasB, hasL2 := false, false
	for i, r := range rows {
		x := c[i]
		newEvent := waves[i].down && (i == 0 || !waves[i-1].down)
		newLow, target, eligible := false, false, false
		if newEvent {
			if current != nil && current.targetIndex < 0 {
				return nil, nil, fmt.Errorf("%s：前一個母波尚未完成就開始新母波", r.Date)
			}
			p := waves[i].peak
			current = &mother{id: waves[i].eventID, peakIndex: p, peakDate: rows[p].Date,
				crossIndex: i, crossDate: r.Date, lowIndex: i, low: x, targetIndex: -1}
			mothers[current.id] = current
			newLow = true
		} else if current != nil && current.targetIndex < 0 && x < current.low {
			current.lowIndex, current.low = i, x
			newLow = true
		}
		if newLow {
			current.versions++
			version = current.id + "_L_" + r.Date
			stage, hasB, hasL2 = waitUp, false, false
		}
		if current != nil && current.targetIndex < 0 {
			eligible = true
			low := current.low
			if i > current.lowIndex {
				switch {
				case stage == waitUp && x > c[i-1]:
					stage, b, hasB = rally, x, true
				case stage == rally:
					if x < c[i-1] {
						stage, l2, hasL2 = pullback, x, true
					} else if x > b {
						b = x
					}
				case stage == pullback:
					if x < l2 {
						l2 = x
					}
				}
			}
			if 100*x >= 115*low {
				target = true
				current.targetIndex = i
			}
		}
		o := observation{eventID: "", knownLowIndex: -1, newEvent: newEvent, eligible: eligible, targetToday: target}
		if current != nil {
			low := current.low
			o.mother, o.eventID = current, current.id
			o.knownLowIndex, o.knownLow = current.lowIndex, low
			o.lowVersionID = version
			o.observedTarget = current.targetIndex >= 0
			o.bounce2 = truth(100*x >= 102*low)
			o.higherLow = stage == pullback && hasB && hasL2 && x > b && l2 > low
		}
		o.priceP = all(days[i].breakPrior3, days[i].aboveMA5, o.bounce2)
		out[i] = o
	}
	return out, mothers, nil
}
