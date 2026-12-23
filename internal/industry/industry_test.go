package industry

import "testing"

func TestNarrow(t *testing.T) {
	for _, c := range []struct {
		in   []string
		want string
	}{
		{[]string{"電子工業", "半導體業"}, "半導體業"}, {[]string{"半導體業", "電子工業"}, "半導體業"},
		{[]string{"電子工業"}, "其他電子業"}, {[]string{"其他電子類"}, "其他電子業"},
		{[]string{"化學生技醫療", "化學工業"}, "化學工業"}, {[]string{"化學生技醫療"}, "生技醫療業"},
		{[]string{"創新板股票", "創新版股票", "汽車工業"}, "汽車工業"}, {[]string{"創新板股票"}, "創新板"},
		{[]string{"其他", "創新板股票"}, "創新板"}, {[]string{"其他"}, "其他"},
		{[]string{"數位雲端類", "電子商務業"}, "數位雲端"}, {[]string{"金融業"}, "金融保險"}, {[]string{"", " "}, ""}, {nil, ""},
	} {
		if got := Narrow(c.in); got != c.want {
			t.Errorf("%v: %q, want %q", c.in, got, c.want)
		}
	}
}

func TestSignature(t *testing.T) {
	a := Signature(map[string]string{"2330": "半導體業", "2317": "其他電子業"})
	if a != Signature(map[string]string{"2317": "其他電子業", "2330": "半導體業"}) || a == Signature(map[string]string{"2330": "半導體業", "2317": "電子零組件業"}) {
		t.Fatal(a)
	}
}
