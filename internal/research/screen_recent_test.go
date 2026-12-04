package research

import (
	"context"
	"testing"
)

// Only the offered spans are accepted, before the database is read.
func TestScreenRecentDaysAreTheOfferedSpans(t *testing.T) {
	for _, n := range []int{0, 1, 7, 15, 250} {
		if _, err := ScreenRecentDates(context.Background(), nil, n); err == nil {
			t.Fatalf("%d days accepted", n)
		}
	}
}
