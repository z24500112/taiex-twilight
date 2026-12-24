package pinenotify

import (
	"testing"

	"twstock/internal/pinescreen"
)

func TestADifferenceSaysWhichEngineGaveUp(t *testing.T) {
	good, late := pinescreen.Result{MS: 12_000}, pinescreen.Result{Error: "x", MS: 361_000}
	for _, c := range []struct {
		mine, theirs pinescreen.Result
		want         string
	}{
		{good, good, ""},
		{late, late, ""},
		{good, late, " (only the other engine failed, after 361 s of at most 360)"},
		{late, good, " (only this engine failed, after 361 s of at most 360)"},
	} {
		if got := onlyOne(c.mine, c.theirs); got != c.want {
			t.Errorf("got %q, want %q", got, c.want)
		}
	}
}
