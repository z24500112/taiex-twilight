package r4

import "fmt"

// The content of the R4 workbook (暮盤_R4_崩盤破底反轉判讀.xlsx) as of the
// last row of a calculation: the daily sheet 每日總指標 and the two
// acceptance sheets 大回檔驗收 and 反轉守底驗收, recalculated from the engine.

// ReportDay is one row of 每日總指標. Pointers are blank cells when nil.
type ReportDay struct {
	Date                       string
	Close                      float64
	C, F                       string
	Score                      *int
	FirstWarning               string
	StateStart                 string
	Notes                      string
	PriceEvidence              bool
	PriceEvidenceDate          string
	ChipConflict               *bool
	RiskNoticeDate             string
	ScopeName                  string
	LockKind                   string
	Cash5Yi                    *float64
	Short, Long, NetShort      *int64
	ShortDelta5, LongDelta5    *int64
	NetShortDelta5             *int64
	MarginYi, MarginDelta5Yi   *float64
	KnownIntradayLow           *float64
	LockedLow                  *float64
	KnownClosingLow            *float64
	ClosingLowDate             string
	IntradayLowDate            string
	CashTodayYi, Cash20Yi      *float64
	MarketCapYi                *float64
	MarginShare                *float64 // AF: margin ÷ market cap
	DensityReturn5             *float64
	OTC                        *float64
	Cooldown                   int
	Factors                    [4]*int
	SourceNoticeID             string
	ShortDelta1                *int64
	ShortDelta5Change          *int64 // AU: today's five-day short change minus yesterday's
	ShortDelta5Change1         *int64 // the reference's own day-over-day figure (first row)
	BaseDate                   string
	StateCode                  *int
	Scope                      string
	CrashOn                    *int
	ReleaseDate, ReleaseReason string
	ReversalDate               string
	ReversalEnd                string
	ReversalResult             string
	ReversalTarget             *float64
	RebreakDate, RebreakEnd    string
	RebreakResult              string
	R4                         Reading
}

// ReportWave is one row of 大回檔驗收's first table: a 15% decline since the
// evaluation start and whether a warning family caught it in advance.
type ReportWave struct {
	PeakDate            string
	PeakClose           float64
	CrossDate           string
	CrossClose          float64
	WarningDate         string // first valid family warning, "" if none
	WarningClose        *float64
	LeadSessions        *int
	Captured            bool
	PriorCloseWarningOn bool
	TroughDate          string
	TroughClose         float64
}

// ReportFamily is one row of 大回檔驗收's second table: a warning family's
// first warning and how it resolved.
type ReportFamily struct {
	Date         string
	Close        float64
	PeakDate     string
	Peak         float64
	Status       string // 命中15%, 先創高失效, 已晚報 or 待定
	Confirmation string
	Sessions     *int
	Activations  int
	EndDate      string
	Open         bool
}

// ReportNotice is one row of 反轉守底驗收: an issued bottom notice and its
// verdicts as known on the report date.
type ReportNotice struct {
	ID           string
	StateCode    int
	StateName    string
	Date         string
	MotherPeak   string
	Displayed    bool
	V18Displayed bool
	FirstOfWave  bool
	V18First     bool
	DisplayDate  string
	Handling     string
	LockedLow    float64
	LockKind     string
	SignalClose  float64
	Main, Two    ReportOutcome // reversal: Main; rebreak: Main is one break, Two two breaks
	Windows      [3]ReportOutcome
}

// ReportOutcome is a verdict cell group: result text, decision date, trading
// days to it and, for hold windows, whether the window is complete.
type ReportOutcome struct {
	Applies bool
	Result  string // 成功, 失敗, 待定 or 發訊時已達標
	Date    string
	Days    *int
	Mature  bool
}

// Report is the whole workbook content.
type Report struct {
	AsOf     string
	Days     []ReportDay
	Waves    []ReportWave
	Families []ReportFamily
	Notices  []ReportNotice
}

var resultNames = map[string]string{"success": "成功", "failure": "失敗", "pending": "待定", "late": "發訊時已達標"}

func (r *Result) dateOf(i int) string {
	if i < 0 {
		return ""
	}
	return r.rows[i].Date
}

// outcomeAsOf is a verdict as known on the last row; one decided later reads 待定.
func (r *Result) outcomeAsOf(o Outcome) ReportOutcome {
	out := ReportOutcome{Applies: true, Result: "待定"}
	if o.Index >= 0 {
		out.Result, out.Date, out.Days = resultNames[o.Status], r.dateOf(o.Index), ptr(o.Days)
	}
	return out
}

// Report builds the workbook content through the last calculated row.
// labels holds the accepted workbook's C/F wording.
func (r *Result) Report(labels map[string]Legacy) (*Report, error) {
	rep := &Report{AsOf: r.rows[len(r.rows)-1].Date}
	for k, d := range r.days {
		p, err := r.Payload(d.date, labels)
		if err != nil {
			return nil, err
		}
		rep.Days = append(rep.Days, r.reportDay(k, d, p))
	}
	rep.Waves = r.reportWaves()
	rep.Families = r.reportFamilies()
	rep.Notices = r.reportNotices()
	return rep, nil
}

func (r *Result) reportDay(k int, d day, p Payload) ReportDay {
	x := d.evidence
	row := ReportDay{Date: d.date, Close: d.close, C: p.LegacyExcel.C, F: p.LegacyExcel.F, Score: d.score,
		FirstWarning: d.crash.firstWarning, Notes: r.notesText(d), ChipConflict: x.ChipConflict,
		ScopeName: scopeNames[d.state.scope], LockKind: "無有效鎖點", Cash5Yi: x.Cash5Yi,
		Short: x.GrossShortOI, Long: x.GrossLongOI, NetShort: x.NetShortOI, ShortDelta5: x.ShortDelta5,
		LongDelta5: x.LongDelta5, NetShortDelta5: x.NetShortDelta5, MarginYi: x.MarginYi, MarginDelta5Yi: x.MarginDelta5Yi,
		KnownIntradayLow: d.knownIntradayLow, KnownClosingLow: d.knownClosingLow,
		ClosingLowDate: d.knownClosingLowDate, IntradayLowDate: d.knownIntradayLowDate,
		CashTodayYi: x.CashTodayYi, Cash20Yi: x.Cash20Yi, MarketCapYi: x.MarketCapYi, DensityReturn5: x.MarginDensityReturn5,
		OTC: x.OTCClose, Cooldown: d.crash.cooldown, ShortDelta1: x.ShortDelta1, ShortDelta5Change1: x.ShortDelta5Change1,
		Scope: d.state.scope, R4: p.R4}
	if x.MarginYi != nil && x.MarketCapYi != nil && *x.MarketCapYi > 0 {
		row.MarginShare = ptr(*x.MarginYi / *x.MarketCapYi)
	}
	if x.ShortDelta5BaseDate != nil {
		row.BaseDate = *x.ShortDelta5BaseDate
	}
	for j, f := range d.factors {
		row.Factors[j] = f.flag()
	}
	if code := d.state.code; code != 0 {
		row.StateCode, row.StateStart = ptr(code), d.state.start
	}
	if s := d.state.source; s != nil {
		row.LockKind, row.LockedLow, row.SourceNoticeID = s.LockedKind, ptr(s.LockedLow), s.ID
		switch d.state.code {
		case StateReversal:
			row.PriceEvidence, row.PriceEvidenceDate = true, s.Date
		case StateRebreak:
			row.RiskNoticeDate = s.Date
		}
	}
	if d.crashOn != unknown {
		v := 0
		if d.crashOn == yes {
			v = 1
		}
		row.CrashOn = &v
	}
	if k > 0 {
		if prev := r.days[k-1].evidence.ShortDelta5; prev != nil && x.ShortDelta5 != nil {
			row.ShortDelta5Change = ptr(*x.ShortDelta5 - *prev)
		}
	}
	if h := p.History; h != nil {
		if rel := h.LastCrashRelease; rel != nil {
			row.ReleaseDate, row.ReleaseReason = rel.Date, rel.Reason
		}
		if n := h.LastReversal; n != nil {
			row.ReversalDate = n.IssuedAt
			row.ReversalResult = resultNames[n.Outcome.Status]
			if n.Outcome.OutcomeDate != nil && n.Outcome.Status != "pending" {
				row.ReversalEnd = *n.Outcome.OutcomeDate
			}
			// The workbook multiplies the floating locked low by 1.15.
			row.ReversalTarget = ptr(n.LockedLow * 1.15)
		}
		if n := h.LastRebreak; n != nil {
			row.RebreakDate = n.IssuedAt
			row.RebreakResult = resultNames[n.OneBreak.Status]
			if n.OneBreak.OutcomeDate != nil && n.OneBreak.Status != "pending" {
				row.RebreakEnd = *n.OneBreak.OutcomeDate
			}
		}
	}
	return row
}

// reportWaves lists the 15% declines whose peak is on or after the
// evaluation start and whose 15% close is known.
func (r *Result) reportWaves() []ReportWave {
	e := r.e
	first := map[string]*ReportFamily{} // wave → first valid family warning
	families := r.reportFamilies()
	for k := range families {
		f := &families[k]
		if f.Status != "命中15%" {
			continue
		}
		if wave := e.waves[r.byIndex(f.Confirmation)].eventID; first[wave] == nil {
			first[wave] = f
		}
	}
	var out []ReportWave
	for _, w := range e.events {
		if r.rows[w.peak].Date < EvaluationStart {
			continue
		}
		row := ReportWave{PeakDate: r.rows[w.peak].Date, PeakClose: float64(e.c[w.peak]) / 100,
			CrossDate: r.rows[w.cross].Date, CrossClose: float64(e.c[w.cross]) / 100,
			TroughDate: r.rows[w.trough].Date, TroughClose: float64(e.c[w.trough]) / 100}
		if f := first[w.id]; f != nil {
			row.Captured, row.WarningDate, row.WarningClose = true, f.Date, ptr(f.Close)
			row.LeadSessions = f.Sessions
		}
		prior := r.crash[w.cross-1]
		row.PriorCloseWarningOn = prior.latched && !prior.unknown
		out = append(out, row)
	}
	return out
}

func (r *Result) byIndex(date string) int {
	for i := len(r.rows) - 1; i >= 0; i-- {
		if r.rows[i].Date == date {
			return i
		}
	}
	panic(fmt.Sprintf("r4: no row %s", date))
}

// reportFamilies adjudicates each warning family's first warning: it is a
// hit when a close reaches 85% of the peak locked at the warning before any
// close above that peak, early when a close above the peak comes first, and
// late when the warning came after the 15% close (reference: replay_v2
// adjudicate).
func (r *Result) reportFamilies() []ReportFamily {
	e := r.e
	var out []ReportFamily
	for _, f := range r.families {
		i := f.firstIndex
		if r.rows[i].Date < EvaluationStart {
			continue
		}
		h := e.c[e.waves[i].peak]
		row := ReportFamily{Date: r.rows[i].Date, Close: r.rows[i].Close, PeakDate: r.rows[e.waves[i].peak].Date,
			Peak: float64(h) / 100, Status: "待定", Activations: f.activations, Open: f.endIndex < 0}
		if !row.Open {
			row.EndDate = r.rows[f.endIndex].Date
		}
		conf := -1
		if e.waves[i].down {
			row.Status, conf = "已晚報", i
		} else {
			for j := i + 1; j < len(r.rows); j++ {
				if e.c[j] > h {
					row.Status, conf = "先創高失效", j
					break
				}
				if e.c[j]*100 <= h*85 {
					row.Status, conf = "命中15%", j
					break
				}
			}
		}
		if conf >= 0 {
			row.Confirmation, row.Sessions = r.rows[conf].Date, ptr(conf-i)
		}
		out = append(out, row)
	}
	return out
}

// reportNotices lists every issued bottom notice of a wave crossing 15%
// on or after the evaluation start, with the V18 candidate's acceptance:
// V18 also refuses a reversal issued on a day of chip conflict (five-day
// cash selling with net short growth), which can change what is displayed.
func (r *Result) reportNotices() []ReportNotice {
	e := r.e
	v18 := make([]*Notice, 0, len(r.notices))
	for _, n := range r.notices {
		if n.StateCode == StateReversal {
			if c := e.evidence(n.Index).ChipConflict; c != nil && *c {
				continue
			}
		}
		copied := *n
		copied.IsDisplayed, copied.DisplayEndDate, copied.DisplayEndReason = false, "", ""
		v18 = append(v18, &copied)
	}
	e.project(v18)
	v18Shown := map[string]bool{}
	for _, n := range v18 {
		v18Shown[n.ID] = n.IsDisplayed
	}
	seen, seenV18 := map[string]bool{}, map[string]bool{}
	var out []ReportNotice
	for _, n := range r.notices {
		if !n.InEvaluation {
			continue
		}
		m := e.mothers[n.EventID]
		row := ReportNotice{ID: n.ID, StateCode: n.StateCode, StateName: stateNames[n.StateCode], Date: n.Date,
			MotherPeak: m.peakDate, Displayed: n.IsDisplayed, V18Displayed: v18Shown[n.ID],
			LockedLow: n.LockedLow, LockKind: n.LockedKind, SignalClose: r.rows[n.Index].Close}
		key := fmt.Sprint(n.StateCode, "|", n.EventID)
		if row.Displayed && !seen[key] {
			row.FirstOfWave, seen[key] = true, true
		}
		if row.V18Displayed && !seenV18[key] {
			row.V18First, seenV18[key] = true, true
		}
		switch {
		case row.Displayed:
			row.DisplayDate, row.Handling = n.Date, "當日接受"
		case n.LateAtIssue:
			row.Handling = "發訊時已達標未接受"
		default:
			row.Handling = "同日較高優先未接受"
		}
		switch n.StateCode {
		case StateReversal:
			row.Main = r.outcomeAsOf(n.Primary)
		case StateRebreak:
			row.Main, row.Two = r.outcomeAsOf(n.OneBreak), r.outcomeAsOf(n.TwoBreak)
		case StateHold:
			last := len(r.rows) - 1
			for k, w := range n.Windows {
				row.Windows[k] = r.outcomeAsOf(w)
				row.Windows[k].Mature = last-n.Index >= w.Horizon
			}
		}
		out = append(out, row)
	}
	return out
}
