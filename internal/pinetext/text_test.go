package pinetext

import (
	"reflect"
	"testing"
)

func TestJudge(t *testing.T) {
	lines := Lines([]Text{{Text: "【綜合】進多｜▲首次級距\n 帶量主攻 "}, {Text: "帶量主攻"}, {Text: " \n"}})
	if want := []string{"【綜合】進多｜▲首次級距", "帶量主攻"}; !reflect.DeepEqual(lines, want) {
		t.Fatal(lines)
	}
	for _, c := range []struct {
		match   string
		phrases []string
		want    bool
		found   []string
	}{
		{Any, []string{"過熱", "進多"}, true, []string{"進多"}},
		{Any, []string{"過熱"}, false, []string{}},
		{All, []string{"進多", "帶量主攻"}, true, []string{"進多", "帶量主攻"}},
		{All, []string{"進多", "過熱"}, false, []string{"進多"}},
		{None, []string{"過熱"}, true, []string{}},
		{None, []string{"過熱", "進多"}, false, []string{"進多"}},
		{Drawn, nil, true, []string{}},
		// A phrase is looked for within one line.
		{Any, []string{"首次級距 帶量"}, false, []string{}},
	} {
		if got, found := Judge(lines, c.match, c.phrases); got != c.want || !reflect.DeepEqual(found, c.found) {
			t.Errorf("%s %v：%v %v", c.match, c.phrases, got, found)
		}
	}
	if got, _ := Judge(nil, Drawn, nil); got {
		t.Error("沒有文字也算有文字")
	}
	if got, _ := Judge(nil, None, []string{"進多"}); !got {
		t.Error("沒有任何文字時，不能有的條件應成立")
	}
	if _, err := Clean([]string{"a\nb"}); err == nil {
		t.Error("多行的關鍵字")
	}
	if got, err := Clean([]string{" 進多 ", "進多", ""}); err != nil || !reflect.DeepEqual(got, []string{"進多"}) {
		t.Error(got, err)
	}
}
