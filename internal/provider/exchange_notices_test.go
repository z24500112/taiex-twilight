package provider

import (
	"os"
	"reflect"
	"testing"
)

func noticeSample(t *testing.T, name string) []byte {
	t.Helper()
	body, err := os.ReadFile("../../testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return body
}

func TestAttentionClausesReadEveryBracketStyle(t *testing.T) {
	for text, want := range map[string][]int{
		"漲幅達32.84%﹝第一款﹞。且7.37倍﹝第三款﹞。":                           {1, 3},
		"比率70.13%<font color='#FF0000'>﹝第十三款﹞</font>。":          {13},
		"漲幅達43.26%(第一款)<br>放大15.24倍(第三款)":                       {1, 3},
		"占總成交量達79.14%（第十三款)":                                    {13},
		"價差達1300.00 元<font color='#FF0000'>﹝第十一款﹞</font>﹝第十一款﹞": {11},
		"累積收盤價漲幅達27.89%。":                                       nil,
	} {
		if got := AttentionClauses(text); !reflect.DeepEqual(got, want) {
			t.Errorf("%s: %v, want %v", text, got, want)
		}
	}
	if (AttentionNotice{Clauses: []int{13}}).Counted() || !(AttentionNotice{Clauses: []int{11, 8}}).Counted() {
		t.Fatal("only 第一款 to 第八款 count toward disposition")
	}
}

func TestParseTWSENotice(t *testing.T) {
	rows, err := ParseTWSENotice(noticeSample(t, "twse-notice-20261201-20261211.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 11 {
		t.Fatalf("%d rows", len(rows))
	}
	byDay := map[string]AttentionNotice{}
	for _, r := range rows {
		if r.Market != "twse" {
			t.Fatal(r.Market)
		}
		byDay[r.Symbol+" "+r.Date] = r
	}
	// 力特: 第三款 and 第四款 on 12/08, then 第一款 three days running.
	if r := byDay["3051 2026-12-08"]; !reflect.DeepEqual(r.Clauses, []int{3, 4}) || !r.Counted() || r.Close == nil || *r.Close != 22.4 || r.PE == nil || *r.PE != 11.26 {
		t.Fatalf("%+v", r)
	}
	for _, d := range []string{"2026-12-09", "2026-12-10"} {
		if r := byDay["3051 "+d]; !reflect.DeepEqual(r.Clauses, []int{1, 3, 4}) {
			t.Fatalf("%s %+v", d, r)
		}
	}
	if r := byDay["3051 2026-12-11"]; !reflect.DeepEqual(r.Clauses, []int{1, 3}) || r.Name != "力特" {
		t.Fatalf("%+v", r)
	}
	// 兆赫's 12/03 hit names 第一款 and, in red, 第十三款; tags are dropped.
	if r := byDay["2485 2026-12-03"]; !reflect.DeepEqual(r.Clauses, []int{1, 13}) || r.Description == "" || containsTag(r.Description) {
		t.Fatalf("%+v", r)
	}
	if r := byDay["1802 2026-12-07"]; r.Counted() || !reflect.DeepEqual(r.Clauses, []int{13}) {
		t.Fatalf("%+v", r)
	}
	// A warrant has no P/E: "-----".
	if r := byDay["033548 2026-12-09"]; r.PE != nil || r.Close == nil {
		t.Fatalf("%+v", r)
	}
	if rows, err := ParseTWSENotice([]byte(`{"stat":"很抱歉，沒有符合條件的資料!"}`)); err != nil || rows != nil {
		t.Fatal(rows, err)
	}
	if _, err := ParseTWSENotice([]byte(`{"stat":"查詢日期大於今日"}`)); err == nil {
		t.Fatal("an error stat is an error")
	}
}

func containsTag(s string) bool {
	for _, r := range s {
		if r == '<' || r == '>' {
			return true
		}
	}
	return false
}

func TestParseTPExAttention(t *testing.T) {
	rows, err := ParseTPExAttention(noticeSample(t, "tpex-attention-20261201-20261211.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 8 {
		t.Fatalf("%d rows", len(rows))
	}
	got := map[string][]int{}
	for _, r := range rows {
		got[r.Symbol+" "+r.Date] = r.Clauses
		if r.Market != "tpex" {
			t.Fatal(r.Market)
		}
	}
	for key, want := range map[string][]int{"1799 2026-12-11": {1, 3}, "1815 2026-12-11": {13}, "2221 2026-12-11": {2, 13}, "1591 2026-12-10": {1}} {
		if !reflect.DeepEqual(got[key], want) {
			t.Errorf("%s: %v, want %v", key, got[key], want)
		}
	}
	if r := rows[0]; r.PE != nil || r.Close == nil || *r.Close != 44.6 {
		t.Fatalf("N/A is no P/E: %+v", r)
	}
}

func TestParseDispositions(t *testing.T) {
	twse, err := ParseTWSEPunish(noticeSample(t, "twse-punish-20261101-20261211.json"))
	if err != nil {
		t.Fatal(err)
	}
	by := map[string]DispositionNotice{}
	for _, d := range twse {
		by[d.Symbol+" "+d.Announced] = d
	}
	if d := by["2485 2026-12-03"]; d.Start != "2026-12-04" || d.End != "2026-12-14" || !d.DayTrade || d.Repeat || d.MatchMinutes != 2 || d.Prepay != "partial" {
		t.Fatalf("兆赫's seven days with 當沖: %+v", d)
	}
	if d := by["6213 2026-12-07"]; !d.Repeat || !d.DayTrade || d.Prepay != "all" || d.Condition != "連續三次及當日沖銷標準" {
		t.Fatalf("聯茂's second disposition prepays every order: %+v", d)
	}
	if d := by["6225 2026-12-01"]; d.Condition != "最近十個營業日已有六次" || d.MatchMinutes != 10 || d.Prepay != "all" {
		t.Fatalf("天瀚 (全額交割) matches every ten minutes: %+v", d)
	}
	if d := by["3593 2026-11-25"]; d.MatchMinutes != 45 {
		t.Fatalf("力銘 (分盤) matches every 45 minutes: %+v", d)
	}
	tpex, err := ParseTPExDisposal(noticeSample(t, "tpex-disposal-20261101-20261211.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(tpex) != 4 {
		t.Fatalf("the separator row is skipped: %d", len(tpex))
	}
	if d := tpex[0]; d.Symbol != "8155" || d.Name != "博智" || d.Start != "2026-12-11" || d.End != "2026-12-17" || d.Announced != "2026-12-10" || d.MatchMinutes != 2 || d.Prepay != "partial" {
		t.Fatalf("%+v", d)
	}
	if d := tpex[3]; d.Symbol != "5490" || !d.DayTrade || d.End != "2026-12-18" {
		t.Fatalf("%+v", d)
	}
}

func TestParseCandidateLists(t *testing.T) {
	date, rows, err := ParseTWSENoteTrans(noticeSample(t, "twse-notetrans-20261211.json"))
	if err != nil || date != "2026-12-11" || len(rows) != 1 || rows[0].Symbol != "911868" || rows[0].Situation != "115年12月1日至115年12月11日等九個營業日已有五次" {
		t.Fatal(date, rows, err)
	}
	date, rows, err = ParseTPExWarning(noticeSample(t, "tpex-warning-20261211.json"))
	if err != nil || date != "2026-12-11" || len(rows) != 6 || rows[0].Symbol != "1591" || rows[0].Name != "駿吉-KY" || rows[0].Situation != "115年12月10日至115年12月11日連續二次" {
		t.Fatal(date, rows, err)
	}
}

func TestCandidateSituationDropsTags(t *testing.T) {
	for in, want := range map[string]string{
		// TPEx's list for 7717 on 2026-12-16.
		"115年12月11日至115年12月16日連續四次<br>115年12月04日至115年12月16日等九個營業日已有五次": "115年12月11日至115年12月16日連續四次，115年12月04日至115年12月16日等九個營業日已有五次",
		" 連續四次 <BR/> 十日內五次<br />": "連續四次，十日內五次",
		"<span>連續二次</span>":       "連續二次",
		"連續二次":                    "連續二次",
	} {
		if got := CandidateSituation(in); got != want {
			t.Errorf("%q: %q", in, got)
		}
	}
	rows, err := candidateRows("tpex", "2026-12-16", []string{"證券代號", "證券名稱", "累計情形"},
		[][]any{{"7717", "萊德光電-KY", "連續四次<br>已有五次"}})
	if err != nil || len(rows) != 1 || rows[0].Situation != "連續四次，已有五次" {
		t.Fatal(rows, err)
	}
}

func TestRocDaysAndMinutes(t *testing.T) {
	for in, want := range map[string]string{"115.12.09": "2026-12-09", "*115/12/11": "2026-12-11", "115年12月11日 公布": "2026-12-11", "99/1/4": "2010-01-04"} {
		if got, err := rocDay(in); err != nil || got != want {
			t.Errorf("%s: %s %v", in, got, err)
		}
	}
	if _, err := rocDay("115/02/30"); err == nil {
		t.Fatal("no such day")
	}
	for in, want := range map[string]int{"約每二分鐘撮合一次": 2, "約每2分鐘撮合一次": 2, "約每二十五分鐘": 25, "約每六十分鐘": 60, "約每４５分鐘": 45, "人工管制": 0} {
		if got := matchMinutes(in); got != want {
			t.Errorf("%s: %d", in, got)
		}
	}
}
