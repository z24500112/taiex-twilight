package r4

import (
	"fmt"
	"strconv"
	"strings"
)

// The workbook's 備註／觀察重點 text, worded as the reference writes it
// (project_states reason, build_recommended_report enrich_row and
// presentation_rows decorate). Numbers follow Python's format specifiers.

// grouped prints x with the given decimals and thousands separators, as
// Python's format(x, ",.Nf").
func grouped(x float64, decimals int) string {
	s := strconv.FormatFloat(x, 'f', decimals, 64)
	sign := ""
	if strings.HasPrefix(s, "-") {
		sign, s = "-", s[1:]
	}
	whole, frac, hasFrac := strings.Cut(s, ".")
	var b strings.Builder
	for i, ch := range whole {
		if i > 0 && (len(whole)-i)%3 == 0 {
			b.WriteByte(',')
		}
		b.WriteRune(ch)
	}
	if hasFrac {
		return sign + b.String() + "." + frac
	}
	return sign + b.String()
}

// signed prints a whole number with an explicit sign and separators
// (Python "+,.0f" or "+,d"; zero prints +0).
func signed(v int64) string {
	if v >= 0 {
		return "+" + grouped(float64(v), 0)
	}
	return grouped(float64(v), 0)
}

const (
	noteReversalFollow = "接續觀察鎖定收盤低點是否失守，以及外資買超與總空回補能否延續；不等於保證長期不破底。"
	// referenceThrough is the last day of the reference's frozen daily rows;
	// on later target days the reference words the closed reversal itself.
	referenceThrough = "2026-11-30"
)

// reasonText is the main state's reason sentence.
func (r *Result) reasonText(i int, p projected) string {
	switch p.code {
	case StateUndecided:
		return "本波已進入15%以上回檔監測，尚無有效的新反轉、再破底或守底主提醒；底部未定案。"
	case StateReversal:
		s := fmt.Sprintf("%s價格形態提醒成立：較高低點後收復前段反彈高點；鎖定收盤低點%s，籌碼支持另列。",
			p.source.Date, grouped(p.source.LockedLow, 2))
		if p.deferEnd {
			s += "今天已達本波反彈15%目標，當日保留第2項，收盤後結束此預測。"
		}
		return s
	case StateRebreak:
		return fmt.Sprintf("%s再破底研究提醒成立，鎖定收盤低點%s；截至今天已觀察%d次分隔破底。新證據可解除警戒，原提醒仍列入驗收。",
			p.source.Date, grouped(p.source.LockedLow, 2), p.breaks)
	case StateHold:
		return fmt.Sprintf("%s價格回穩、總空減少及現貨改善條件成立；預判盤中低點%s可守穩，已追蹤%d個交易日，30／60／100日期限分別驗收。",
			p.source.Date, grouped(p.source.LockedLow, 2), i-p.source.Index)
	}
	if p.scope == scopeCompleted {
		return "本波反彈目標已達，底部監測結束；保留上一狀態與日期，不延長多頭或守底承諾。"
	}
	return "尚未進入符合條件的15%以上回檔母波；四類底部判讀目前不適用，大回檔警報另列。"
}

// notesText is the day's full 備註／觀察重點.
func (r *Result) notesText(d day) string {
	p, x := d.state, d.evidence
	parts := []string{r.reasonText(d.index, p)}
	if x.ShortDelta5 != nil && x.LongDelta5 != nil && x.NetShortDelta5 != nil {
		parts = append(parts, fmt.Sprintf("近5日總空%s口、總多%s口，淨空增減%s口；淨空增加不全等於新開空單。",
			signed(*x.ShortDelta5), signed(*x.LongDelta5), signed(*x.NetShortDelta5)))
	} else {
		parts = append(parts, "近5日外資期貨拆解資料不足，不代填為零。")
	}
	if x.Cash5Yi != nil {
		cash := *x.Cash5Yi
		way := "持平"
		if cash > 0 {
			way = "買超"
		} else if cash < 0 {
			way = "賣超"
		}
		if cash < 0 {
			cash = -cash
		}
		parts = append(parts, fmt.Sprintf("近5日外資現貨%s%s億元。", way, grouped(cash, 2)))
	}
	if x.ChipConflict != nil && *x.ChipConflict {
		parts = append(parts, "現貨5日賣超且淨空增加，籌碼偏弱；列為觀察，不覆蓋已成立的價格反轉。")
	}
	if d.crash.firstWarning != "" {
		parts = append(parts, fmt.Sprintf("保留首次警報%s；當日分數不是機率，警報是否有效另看警報欄。", d.crash.firstWarning))
	}
	switch p.code {
	case StateReversal:
		parts = append(parts, noteReversalFollow)
	case StateRebreak:
		parts = append(parts, "接續觀察是否收盤破鎖定低點，或有新反轉／守底證據解除；不保證會再破兩次。")
	case StateHold:
		parts = append(parts, "接續分30、60、100交易日檢查固定盤中低點；不把鎖定低點向下移動。")
	default:
		parts = append(parts, "接續等待適用母波中的新價格或守底提醒；不把資料不足當多頭或空頭。")
	}
	notes := strings.Join(parts, " ")
	// The workbook keeps the engine's own note: on a target day after the
	// reference's frozen rows the closed reversal is worded by the engine.
	if p.scope == scopeTargetToday && d.date > referenceThrough {
		notes = strings.Replace(notes, noteReversalFollow, "本筆預測已結案，後續等待新的適用訊號；不保證未來不再破底。", 1)
	}
	return notes
}

var scopeNames = map[string]string{
	scopeMonitoring:  "本波監測中",
	scopeTargetToday: "本波反彈目標今日達成",
	scopeHold:        "固定期限守底追蹤中",
	scopeCompleted:   "本波底部監測已結束",
	scopeNone:        "目前沒有符合範圍的回檔母波",
}
