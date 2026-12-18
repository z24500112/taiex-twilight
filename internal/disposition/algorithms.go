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
