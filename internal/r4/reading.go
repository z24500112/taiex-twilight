package r4

import (
	"fmt"
	"math/big"
)

// SchemaVersion names the published reading format (the handoff's daily
// contract mupan-r4.daily.v1).
const SchemaVersion = "mupan-r4.daily.v1"

// Payload is the published reading of one trading day.
type Payload struct {
	SchemaVersion        string    `json:"schemaVersion"`
	ModelVersion         string    `json:"modelVersion"`
	PresentationVersion  string    `json:"presentationVersion"`
	AsOf                 string    `json:"asOf"`
	LegacyExcel          Legacy    `json:"legacyExcel"`
	StateCode            *int      `json:"stateCode"`
	Scope                string    `json:"scope"`
	CrashActive          *bool     `json:"crashActive"`
	Risk                 Risk      `json:"risk"`
	R4                   Reading   `json:"r4"`
	Data                 Data      `json:"data"`
	History              *History  `json:"history"`
	Evidence             *Evidence `json:"evidence"`
	Audit                Audit     `json:"audit"`
	LastCompleteSnapshot *Payload  `json:"lastCompleteSnapshot"`
}

// Legacy is the workbook's C (主狀態) and F (大回檔警報存續) text.
type Legacy struct {
	C       string `json:"C"`
	CHeader string `json:"CHeader"`
	F       string `json:"F"`
	FHeader string `json:"FHeader"`
}

type Risk struct {
	Score         *int    `json:"score"`
	MaxScore      int     `json:"maxScore"`
	IsProbability bool    `json:"isProbability"`
	Factors       Factors `json:"factors"`
}

type Factors struct {
	ForeignFutures *int `json:"foreignFutures"`
	MarginDensity  *int `json:"marginDensity"`
	Price          *int `json:"price"`
	OTC            *int `json:"otc"`
}

// Answer is one of the three questions. Active is nil when unknown.
type Answer struct {
	Code   string `json:"code"`
	Active *bool  `json:"active"`
	Label  string `json:"label"`
}

type Lock struct {
	Value    float64 `json:"value"`
	Kind     string  `json:"kind"`
	IssuedAt string  `json:"issuedAt"`
	NoticeID string  `json:"noticeId"`
}

type Reading struct {
	MainReading     string `json:"mainReading"`
	Crash           Answer `json:"crash"`
	Rebreak         Answer `json:"rebreak"`
	Reversal        Answer `json:"reversal"`
	ActiveLockedLow *Lock  `json:"activeLockedLow"`
}

type Data struct {
	Status             string   `json:"status"`
	Complete           bool     `json:"complete"`
	SignalsEvaluated   bool     `json:"signalsEvaluated"`
	LastCompleteAsOf   *string  `json:"lastCompleteAsOf"`
	MissingFields      []string `json:"missingFields"`
	QualityNotes       []string `json:"qualityNotes"`
	OfficiallyVerified *bool    `json:"officiallyVerified"`
}

type History struct {
	CurrentFirstWarningDate    *string       `json:"currentFirstWarningDate"`
	HistoricalFirstWarningDate *string       `json:"historicalFirstWarningDate"`
	WarningRole                *string       `json:"warningRole"`
	LastCrashRelease           *Release      `json:"lastCrashRelease"`
	LastReversal               *NoticeView   `json:"lastReversal"`
	LastRebreak                *NoticeView   `json:"lastRebreak"`
	LastHoldClue               *NoticeView   `json:"lastHoldClue"`
	HistoricalLow              HistoricalLow `json:"historicalLow"`
}

type Release struct {
	Date       string `json:"date"`
	ReasonCode string `json:"reasonCode"`
	Reason     string `json:"reason"`
}

type HistoricalLow struct {
	Closing      *float64 `json:"closing"`
	ClosingDate  *string  `json:"closingDate"`
	Intraday     *float64 `json:"intraday"`
	IntradayDate *string  `json:"intradayDate"`
	IsActiveLock bool     `json:"isActiveLock"`
}

// NoticeView is a past notice as known on the reading's date: an outcome
// decided later is still pending here.
type NoticeView struct {
	NoticeID         string  `json:"noticeId"`
	StateCode        int     `json:"stateCode"`
	IssuedAt         string  `json:"issuedAt"`
	EventID          string  `json:"eventId"`
	LockedLow        float64 `json:"lockedLow"`
	LockedLowDate    string  `json:"lockedLowDate"`
	LockedLowKind    string  `json:"lockedLowKind"`
	DisplayEndedAt   *string `json:"displayEndedAt"`
	DisplayEndReason *string `json:"displayEndReason"`

	Outcome *OutcomeView `json:"outcome,omitempty"` // reversal
	Target  *float64     `json:"target,omitempty"`  // reversal: locked low × 1.15

	OneBreak                    *OutcomeView `json:"oneBreak,omitempty"` // rebreak
	TwoBreak                    *OutcomeView `json:"twoBreak,omitempty"`
	ObservedSeparatedBreakDates *[]string    `json:"observedSeparatedBreakDates,omitempty"`

	Windows []WindowView `json:"windows,omitempty"` // hold clue
}

type OutcomeView struct {
	Status        string  `json:"status"`
	OutcomeDate   *string `json:"outcomeDate"`
	DaysToOutcome *int    `json:"daysToOutcome"`
}

type WindowView struct {
	TradingDays int `json:"tradingDays"`
	OutcomeView
}

type Evidence struct {
	Close                float64  `json:"close"`
	OTCClose             *float64 `json:"otcClose"`
	CashTodayYi          *float64 `json:"cashTodayYi"`
	Cash5Yi              *float64 `json:"cash5Yi"`
	Cash20Yi             *float64 `json:"cash20Yi"`
	GrossLongOI          *int64   `json:"grossLongOI"`
	GrossShortOI         *int64   `json:"grossShortOI"`
	NetShortOI           *int64   `json:"netShortOI"`
	LongDelta5           *int64   `json:"longDelta5"`
	ShortDelta5          *int64   `json:"shortDelta5"`
	NetShortDelta5       *int64   `json:"netShortDelta5"`
	ShortDelta1          *int64   `json:"shortDelta1"`
	ShortDelta5Change1   *int64   `json:"shortDelta5Change1"`
	ShortDelta5BaseDate  *string  `json:"shortDelta5BaseDate"`
	MarginYi             *float64 `json:"marginYi"`
	MarketCapYi          *float64 `json:"marketCapYi"`
	MarginDelta5Yi       *float64 `json:"marginDelta5Yi"`
	MarginDensityReturn5 *float64 `json:"marginDensityReturn5"`
	ChipConflict         *bool    `json:"chipConflict"`
	ChipGateEnabled      bool     `json:"chipGateEnabled"`
}

type Audit struct {
	Engine             string  `json:"engine"`
	LegacyLabelsSource *string `json:"legacyLabelsSource"`
	ChipGateEnabled    bool    `json:"chipGateEnabled"`
	IsProbability      bool    `json:"scoreIsProbability"`
}

var stateNames = map[int]string{1: "底部未定案", 2: "價格反轉偏多", 3: "再破底警戒", 4: "底部守穩預判"}

var releaseNames = map[string]string{
	releaseHigherThanLockedH: "收盤高於鎖定高點",
	releaseReboundReset:      "原波反彈重置",
	releaseTwoClosesAboveMA:  "連兩日站回20日均線且現貨5日轉正",
}

// Dates lists the evaluated trading days.
func (r *Result) Dates() []string {
	out := make([]string, len(r.days))
	for i, d := range r.days {
		out[i] = d.date
	}
	return out
}

// Payload is the reading of one evaluated trading day. labels holds the
// workbook's C/F wording for the days it covers; other days get the wording
// generated from the state.
func (r *Result) Payload(date string, labels map[string]Legacy) (Payload, error) {
	k, ok := r.byDate[date]
	if !ok {
		return Payload{}, fmt.Errorf("%s 不是已計算的交易日", date)
	}
	d := r.days[k]
	if d.crashOn == unknown {
		var last *Payload
		for j := k - 1; j >= 0; j-- {
			if r.days[j].crashOn != unknown {
				p, e := r.Payload(r.days[j].date, labels)
				if e != nil {
					return Payload{}, e
				}
				last = &p
				break
			}
		}
		return Pending(date, nil, last, "必要資料尚未完整"), nil
	}
	var previous *day
	if k > 0 {
		previous = &r.days[k-1]
	}
	history := r.history(k)
	legacy, source := legacyText(d), "generated_from_v17_state"
	if l, ok := labels[date]; ok {
		legacy, source = l, "attached_workbook"
	}
	p := Payload{SchemaVersion: SchemaVersion, ModelVersion: "V17", PresentationVersion: "R4", AsOf: date,
		LegacyExcel: legacy, Scope: d.state.scope, CrashActive: d.crashOn.boolean(),
		Risk: Risk{Score: d.score, MaxScore: 100, Factors: Factors{d.factors[0].flag(), d.factors[1].flag(), d.factors[2].flag(), d.factors[3].flag()}},
		R4:   reading(d, history, previous),
		Data: Data{Status: "complete", Complete: true, SignalsEvaluated: true, LastCompleteAsOf: ptr(date),
			MissingFields: []string{}, QualityNotes: []string{}},
		History: &history, Evidence: ptr(d.evidence),
		Audit: Audit{Engine: EngineVersion, LegacyLabelsSource: &source}}
	if d.state.code != 0 {
		p.StateCode = ptr(d.state.code)
	}
	if d.note != "" {
		p.Data.QualityNotes = append(p.Data.QualityNotes, d.note)
	}
	return p, nil
}

// Pending is the reading of a day whose inputs are incomplete: every answer
// is unknown and the last complete reading is kept under its own date.
func Pending(date string, missing []string, last *Payload, reason string) Payload {
	unknownAnswer := Answer{Code: "UNKNOWN", Label: "資料不足／待更新"}
	p := Payload{SchemaVersion: SchemaVersion, ModelVersion: "V17", PresentationVersion: "R4", AsOf: date,
		LegacyExcel: Legacy{C: "資料不足／待更新", CHeader: "主狀態", F: "資料不足／待更新", FHeader: "大回檔警報存續"},
		Scope:       "pending_data", Risk: Risk{MaxScore: 100},
		R4:    Reading{MainReading: reason, Crash: unknownAnswer, Rebreak: unknownAnswer, Reversal: unknownAnswer},
		Data:  Data{Status: "pending", MissingFields: append([]string{}, missing...), QualityNotes: []string{reason}},
		Audit: Audit{Engine: EngineVersion}}
	if last != nil {
		copied := *last
		copied.LastCompleteSnapshot = nil
		p.LastCompleteSnapshot = &copied
		p.Data.LastCompleteAsOf = ptr(copied.AsOf)
	}
	return p
}

func legacyText(d day) Legacy {
	l := Legacy{CHeader: "主狀態", FHeader: "大回檔警報存續"}
	switch {
	case d.state.code != 0:
		l.C = fmt.Sprintf("%d %s", d.state.code, stateNames[d.state.code])
	case d.state.scope == scopeCompleted:
		l.C = "本波已結案"
	default:
		l.C = "不在適用範圍"
	}
	switch {
	case d.crashOn == yes:
		l.F = "仍有效"
	case d.crashOn == no && d.crash.firstWarning != "":
		l.F = "已解除／歷史首警"
	case d.crashOn == no:
		l.F = "未啟動／已解除"
	default:
		l.F = "資料不足／待更新"
	}
	return l
}

func (r *Result) dateAt(index int) string { return r.rows[index].Date }

// outcome hides a verdict reached after the reading's date.
func (r *Result) outcome(o Outcome, asOf string) OutcomeView {
	if o.Index >= 0 && r.dateAt(o.Index) <= asOf {
		return OutcomeView{Status: o.Status, OutcomeDate: ptr(r.dateAt(o.Index)), DaysToOutcome: ptr(o.Days)}
	}
	return OutcomeView{Status: "pending"}
}

func (r *Result) noticeView(n *Notice, asOf string) *NoticeView {
	if n == nil {
		return nil
	}
	v := &NoticeView{NoticeID: n.ID, StateCode: n.StateCode, IssuedAt: n.Date, EventID: n.EventID,
		LockedLow: n.LockedLow, LockedLowDate: n.LockedDate, LockedLowKind: n.LockedKind}
	if n.DisplayEndDate != "" && n.DisplayEndDate <= asOf {
		v.DisplayEndedAt, v.DisplayEndReason = ptr(n.DisplayEndDate), ptr(n.DisplayEndReason)
	}
	switch n.StateCode {
	case StateReversal:
		v.Outcome = ptr(r.outcome(n.Primary, asOf))
		target := new(big.Rat).Mul(decimal(n.LockedLow), big.NewRat(115, 100))
		v.Target = ptr(float(target))
	case StateRebreak:
		v.OneBreak, v.TwoBreak = ptr(r.outcome(n.OneBreak, asOf)), ptr(r.outcome(n.TwoBreak, asOf))
		seen := []string{}
		for _, date := range n.BreakDates {
			if date <= asOf {
				seen = append(seen, date)
			}
		}
		v.ObservedSeparatedBreakDates = &seen
	case StateHold:
		for _, w := range n.Windows {
			v.Windows = append(v.Windows, WindowView{TradingDays: w.Horizon, OutcomeView: r.outcome(w, asOf)})
		}
	}
	return v
}

// history lists what was known on day k: the latest displayed notice of each
// state, the last warning release and the wave's lows. None of it is a
// signal in force today.
func (r *Result) history(k int) History {
	d := r.days[k]
	asOf := d.date
	latest := map[int]*Notice{}
	for _, n := range r.notices { // in issue order
		if n.IsDisplayed && n.InEvaluation && n.Date <= asOf {
			latest[n.StateCode] = n
		}
	}
	h := History{LastReversal: r.noticeView(latest[StateReversal], asOf),
		LastRebreak: r.noticeView(latest[StateRebreak], asOf), LastHoldClue: r.noticeView(latest[StateHold], asOf),
		HistoricalLow: HistoricalLow{Closing: d.knownClosingLow, Intraday: d.knownIntradayLow}}
	if d.knownClosingLowDate != "" {
		h.HistoricalLow.ClosingDate = ptr(d.knownClosingLowDate)
	}
	if d.knownIntradayLowDate != "" {
		h.HistoricalLow.IntradayDate = ptr(d.knownIntradayLowDate)
	}
	for j := k; j >= 0; j-- {
		if c := r.days[j].crash; c.exited {
			h.LastCrashRelease = &Release{Date: r.days[j].date, ReasonCode: c.exitReason, Reason: releaseNames[c.exitReason]}
			break
		}
	}
	first := d.crash.firstWarning
	if d.crashOn == yes && first != "" {
		h.CurrentFirstWarningDate = ptr(first)
	}
	historical := d.crash.lastArchivedWarning
	if d.crashOn != yes && first != "" {
		historical = first
	}
	if historical != "" {
		h.HistoricalFirstWarningDate = ptr(historical)
	}
	h.WarningRole = ptr(d.crash.role)
	return h
}

func answer(code string, active bool, label string) Answer {
	return Answer{Code: code, Active: ptr(active), Label: label}
}

// reading is the R4 main sentence, the three answers and the lock in force
// (reference: r4_adapter _reading). A reversal whose wave reached its target
// today is closed after the close; a hold clue is only a clue.
func reading(d day, h History, previous *day) Reading {
	code, scope, crash := d.state.code, d.state.scope, d.crashOn == yes
	afterClose := scope == scopeTargetToday
	reversalActive := code == StateReversal && scope == scopeMonitoring
	rebreakActive := code == StateRebreak && scope == scopeMonitoring
	holdClue := code == StateHold && (scope == scopeMonitoring || scope == scopeHold)
	lastSuccess := h.LastReversal != nil && h.LastReversal.Outcome.Status == "success"
	var main string
	switch {
	case afterClose:
		main = "反轉目標今日達成，收盤後結案"
	case crash && reversalActive:
		main = "大回檔警報有效；價格反轉追蹤中"
	case crash && rebreakActive:
		main = "大回檔警報有效；再破底警戒"
	case crash:
		main = "大回檔警報有效，底部待確認"
	case reversalActive:
		main = "價格反轉成立，追蹤是否達標"
	case rebreakActive:
		main = "再破底警戒有效"
	case holdClue:
		main = "守底線索，未確認"
	case code == StateUndecided && scope == scopeMonitoring:
		main = "底部未定案，等待新有效訊號"
	case scope == scopeCompleted:
		falling := previous != nil && d.close < previous.close
		main = "前波已結案，等待新有效訊號"
		if lastSuccess && falling {
			main = "前波反轉已達標，反彈後拉回觀察"
		}
	default:
		main = "目前沒有符合範圍的回檔母波"
	}
	out := Reading{MainReading: main}
	switch {
	case afterClose || (scope == scopeCompleted && lastSuccess):
		out.Reversal = answer("COMPLETED_TARGET", false, "前次已達標結案")
	case reversalActive:
		out.Reversal = answer("ACTIVE", true, "價格反轉有效")
	case holdClue:
		out.Reversal = answer("HOLD_CLUE_ONLY", false, "僅守底線索")
	case scope == scopeCompleted:
		out.Reversal = answer("COMPLETED", false, "前波已結案")
	default:
		out.Reversal = answer("NONE", false, "尚無有效反轉")
	}
	switch {
	case rebreakActive:
		out.Rebreak = answer("ACTIVE", true, "再破底警戒有效")
	case holdClue:
		out.Rebreak = answer("HOLD_CLUE_ONLY", false, "守底線索，未確認")
	default:
		out.Rebreak = answer("NONE", false, "無新有效預測")
	}
	if crash {
		out.Crash = answer("ACTIVE", true, "警報有效")
	} else {
		out.Crash = Answer{Code: "OFF", Active: d.crashOn.boolean(), Label: "目前未啟動"}
	}
	if (reversalActive || rebreakActive || holdClue) && d.state.source != nil {
		s := d.state.source
		out.ActiveLockedLow = &Lock{Value: s.LockedLow, Kind: s.LockedKind, IssuedAt: s.Date, NoticeID: s.ID}
	}
	return out
}
