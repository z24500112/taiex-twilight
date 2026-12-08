package r4

import "fmt"

// crashDay is the large-decline warning on one day (reference: replay_v6
// simulate, model rearm_raw20).
type crashDay struct {
	exited     bool
	exitReason string
	latched    bool
	unknown    bool // latched while the five-day cash sum is unknown
	// firstWarning is the first warning of the current warning family, or of
	// the last closed one; role says which.
	firstWarning        string
	role                string
	lastArchivedWarning string
}

const (
	releaseHigherThanLockedH = "higherThanLockedH"
	releaseReboundReset      = "dcReboundReset"
	releaseTwoClosesAboveMA  = "twoClosesAboveMA20AndCash5Positive"
)

type warningFamily struct {
	firstWarning string
	peak         int64
}

// crashWarnings runs the warning lifecycle. A warning needs a score of at
// least 75 with the price condition; base warnings are at least 21 trading
// days apart. A warning ends when a close is strictly above the peak locked
// at the warning, when the decline wave resets, or after two closes above
// the 20-day average with a positive five-day cash sum. After an exit a new
// qualifying day restarts it.
func crashWarnings(rows []Row, c []int64, waves []waveDay, fs []riskFeature) ([]crashDay, error) {
	raw := make([]tri, len(rows))
	base := make([]bool, len(rows))
	last := -1 << 40
	for i, f := range fs {
		if f.score == nil {
			continue
		}
		hit := *f.score >= 75 && f.price == yes
		raw[i] = truth(hit)
		if hit && i-last > 20 {
			base[i], last = true, i
		}
	}
	out := make([]crashDay, len(rows))
	latched, activatedBefore := false, false
	var lockedH int64
	var family *warningFamily
	archived := ""
	lastExit := -1
	for i, r := range rows {
		reset := i > 0 && waves[i-1].down && !waves[i].down
		var reasons []string
		if latched {
			if c[i] > lockedH {
				reasons = append(reasons, releaseHigherThanLockedH)
			}
			if reset {
				reasons = append(reasons, releaseReboundReset)
			}
			if i > 0 && fs[i].aboveMA20 == yes && fs[i-1].aboveMA20 == yes && fs[i].cash5 != nil && *fs[i].cash5 > 0 {
				reasons = append(reasons, releaseTwoClosesAboveMA)
			}
		}
		exited := len(reasons) > 0
		if exited {
			latched, lastExit = false, i
		}
		if family != nil && (c[i] > family.peak || reset) {
			archived, family = family.firstWarning, nil
		}
		extra := !base[i] && !latched && !exited && activatedBefore && lastExit >= 0 && lastExit < i && raw[i] == yes
		if !latched && (base[i] || extra) && !exited {
			if raw[i] != yes {
				return nil, fmt.Errorf("%s：警報啟動日條件不成立", r.Date)
			}
			peak := c[waves[i].peak]
			if family == nil {
				family = &warningFamily{firstWarning: r.Date, peak: peak}
			} else if family.peak != peak {
				return nil, fmt.Errorf("%s：同一警報族群的鎖定高點不一致", r.Date)
			}
			latched, lockedH, activatedBefore = true, peak, true
		}
		d := crashDay{exited: exited, latched: latched, lastArchivedWarning: archived, role: "none"}
		if exited {
			d.exitReason = reasons[0]
		}
		d.unknown = latched && fs[i].cash5 == nil
		switch {
		case family != nil:
			d.firstWarning, d.role = family.firstWarning, "currentFamily"
		case archived != "":
			d.firstWarning, d.role = archived, "historicalClosed"
		}
		out[i] = d
	}
	return out, nil
}
