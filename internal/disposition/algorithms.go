package disposition

import "math"

// Algorithm is a version of the rules that grade a candidate's next-day
// odds. The candidates, their thresholds and their chips follow the
// exchanges' rules and are the same for every version; a version only
// decides the level. Every version grades every day, so the page can switch
// between them and compare their records. A change of the grading is a new
// version appended here; a released version never changes.
type Algorithm struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	Released string   `json:"released"`
	Rules    []string `json:"rules"` // the version's settings as the page lists them
	grade    func(t Thresholds, ev Evidence) string
	// adjust, when set, reads the shared thresholds the version's way before
	// grading: what it returns is saved with the version's rows, so the page
	// and the mail show the version's own easiest move. It must not change
	// the options it is given.
	adjust func(t Thresholds, ev Evidence) (Thresholds, Evidence)
	// rules, when set, are the exchanges' own of the day that follows; the
	// versions without go on with those they were released with (Markets).
	rules func(market, day string) Rules
}

// read gives a row's thresholds and chips by the version's rules, for the
// business day after day.
func (a Algorithm) read(r Row, day string) (Thresholds, Evidence) {
	if a.rules == nil || r.input == nil {
		return r.Thresholds, r.Evidence
	}
	t, ev := ComputeBy(*r.input, a.rules(r.Market, day)), r.Evidence
	ev.Aligned = aligned(t, ev)
	return t, ev
}

// Apply gives a candidate's thresholds and chips as the version reads them,
// and its level.
func (a Algorithm) Apply(t Thresholds, ev Evidence) (Thresholds, Evidence, string) {
	if a.adjust != nil {
		t, ev = a.adjust(t, ev)
	}
	return t, ev, a.grade(t, ev)
}

// Grade gives a candidate's level under the version.
func (a Algorithm) Grade(t Thresholds, ev Evidence) string {
	_, _, level := a.Apply(t, ev)
	return level
}

// LiveFrom is the first day whose odds were published: the verification of
// the versions on days the site had not seen yet starts with its next day.
const LiveFrom = "2026-12-11"

// LiveDays is how many business days the published odds are followed.
const LiveDays = 20

// distanceGrade grades by the move the easiest counting option needs: 高
// when none is needed, or at most aligned with the chips leaning that way;
// 中 up to mid; 低 beyond, or when nothing within the limits counts.
func distanceGrade(aligned, mid float64) func(Thresholds, Evidence) string {
	return func(t Thresholds, ev Evidence) string {
		switch {
		case t.Easiest == nil || math.IsNaN(t.Distance):
			return "低"
		case t.Distance == 0, t.Distance <= aligned && ev.Aligned:
			return "高"
		case t.Distance <= mid:
			return "中"
		}
		return "低"
	}
}

// secondNeedsRise has 第二款 need a close above the reference: the
// exchanges announce it on a rise only. Of the 3,697 第二款 announcements
// from 2021-06 to 2026-12-18, 3,693 closed up; the other four closed above
// a reference an ex-right or a par change had moved (3026, 5314, 6469,
// 8932). So the option needs at least the smallest rise (a stock's tick: an
// ETF's is finer, which only overstates its need by a hair), and the easiest
// move and the chips' alignment are read again.
func secondNeedsRise(t Thresholds, ev Evidence) (Thresholds, Evidence) {
	if t.Reference <= 0 {
		return t, ev
	}
	rise, ok := PriceFor(t.Reference, 0, true, false)
	options := make([]Option, len(t.Options))
	copy(options, t.Options)
	for i := range options {
		o := &options[i]
		if o.Clause != 2 || !o.Up || o.Price >= rise {
			continue
		}
		o.Price, o.Reachable = rise, ok
		o.Percent = math.Round((rise/t.Reference-1)*10000) / 100
		o.Note = "需收漲；未計與大盤的差幅"
	}
	t.Options = options
	t.pick()
	ev.Aligned = aligned(t, ev)
	return t, ev
}

// room is how far, in percent, the next close can go against the move of an
// option and the option still count: 4 when even a fall of 4 % does. Below 0
// the stock has to move first. 第三款 is left out, as it waits for the volume as
// well: 16 of its 46 days without a move came true. NaN none.
func room(o Option, lots float64) float64 {
	if !o.Counts || !o.Reachable || o.Clause == 3 || (o.Met != nil && !*o.Met) || (o.Lots > 0 && lots < o.Lots) {
		return math.NaN()
	}
	if o.Up {
		return -o.Percent
	}
	return o.Percent
}

// mostRoom is the option with the most room, and that room.
func (t Thresholds) mostRoom() (int, float64) {
	at, most := -1, math.NaN()
	for i, o := range t.Options {
		if r := room(o, t.Lots); !math.IsNaN(r) && (at < 0 || r > most) {
			at, most = i, r
		}
	}
	return at, most
}

// widest reads the thresholds as secondNeedsRise does and, where an unchanged
// close counts, shows the option with the most room as the easiest.
func widest(t Thresholds, ev Evidence) (Thresholds, Evidence) {
	t, ev = secondNeedsRise(t, ev)
	if at, most := t.mostRoom(); at >= 0 && most >= 0 {
		t.Easiest, t.Distance = &t.Options[at], 0
		ev.Aligned = aligned(t, ev)
	}
	return t, ev
}

// roomGrade grades by that room. Of the 4,020 candidates from 2021-08 to
// 2026-12-10, by the rules of their time, 97 % were disposed of with 8 % of room
// and more, 89 with 6 to 8, 78 with 4 to 6, 70 with 2 to 4 and 53 with less; 28
// when a move was needed. 高 from 4 % on came true for 92 %, 中 for 52 and 低 for
// 30, where distanceGrade(3, 6) had 74, 31 and 28.
func roomGrade(high, near float64) func(Thresholds, Evidence) string {
	return func(t Thresholds, ev Evidence) string {
		_, most := t.mostRoom()
		switch {
		case most >= high:
			return "高"
		case t.Easiest == nil || math.IsNaN(t.Distance):
			return "低"
		case t.Distance == 0, t.Distance <= near && ev.Aligned:
			return "中"
		}
		return "低"
	}
}

// Algorithms are the versions, oldest first; the last is the default.
var Algorithms = []Algorithm{
	{ID: "v1", Name: "門檻距離＋籌碼方向", Released: "2026-12-12", grade: distanceGrade(3, 6), Rules: []string{
		"候選股：再被列一次計入的注意（第一～八款）就會處置的股票，與交易所的名單",
		"門檻：明天要再被列入第一、二、三、四、七款所需的收盤價與成交量；只差第一款的股票只看第一款",
		"距離：最容易觸發的門檻所需的漲跌幅（0 表示平盤也會觸發）",
		"高：距離 0；或距離 3% 以內，且今天的漲跌與主力或外資投信的買賣超都和所需方向一致",
		"中：距離 6% 以內",
		"低：其他，包括漲跌停內不會觸發",
	}},
	{ID: "v2", Name: "第二款需收漲", Released: "2026-12-19", grade: distanceGrade(3, 6), adjust: secondNeedsRise, Rules: []string{
		"候選股：再被列一次計入的注意（第一～八款）就會處置的股票，與交易所的名單",
		"門檻：明天要再被列入第一、二、三、四、七款所需的收盤價與成交量；只差第一款的股票只看第一款",
		"第二款（30、60、90 日起迄漲幅）另須明天收漲，至少漲一檔：2021-06 至 2026-12-18 的第二款注意 3,697 筆中有 3,693 筆當天收漲，其餘 4 筆是除權或變更面額後的參考價",
		"距離：最容易觸發的門檻所需的漲跌幅（0 表示平盤也會觸發）",
		"高：距離 0；或距離 3% 以內，且今天的漲跌與主力或外資投信的買賣超都和所需方向一致",
		"中：距離 6% 以內",
		"低：其他，包括漲跌停內不會觸發",
	}},
	{ID: "v3", Name: "115/12/18 新規定＋緩衝分級", Released: "2026-12-29", grade: roomGrade(4, 3), adjust: widest, rules: RulesAfter, Rules: []string{
		"候選股：再被列一次計入的注意（第一～八款）就會處置的股票，與交易所的名單",
		"依兩個交易所 115/12/18 起的規定：第一款要六日累積漲跌超過 35%，和全體、同類股的差幅都在 30% 以上，起迄價差的條件刪除；上櫃的第二、三、四、七款改成和上市相同（例如第四款週轉率 5% 改為 10%）。更早的日子用當時的規定",
		"本益比是負的或 60 倍以上的股票，不看和同類股的差幅；第三款的成交量至少要 500 張（上櫃在新規定之前是 300 張）",
		"門檻：明天要再被列入第一、二、三、四、七款所需的收盤價與成交量；只差第一款的股票只看第一款",
		"第二款（30、60、90 日起迄漲幅）另須明天收漲，至少漲一檔",
		"緩衝：明天往反方向走多少仍會觸發，例如漲幅類的條件，明天跌 4% 仍會觸發，緩衝就是 4%；取緩衝最大的條件，不含還要靠成交量的第三款",
		"高：緩衝 4% 以上（2021-08 至 2026-12-10 的紀錄約 92% 真的被處置）",
		"中：平盤會觸發但緩衝不到 4%；或再走 3% 以內就會觸發，且今天的漲跌與主力或外資投信的買賣超都和所需方向一致（約 52%）",
		"低：其他，包括漲跌停內不會觸發（約 30%）",
	}},
}

// Default is the version the page opens with and the mail follows.
func Default() Algorithm { return Algorithms[len(Algorithms)-1] }

// ByID finds a version.
func ByID(id string) (Algorithm, bool) {
	for _, a := range Algorithms {
		if a.ID == id {
			return a, true
		}
	}
	return Algorithm{}, false
}
