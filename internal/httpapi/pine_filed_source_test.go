package httpapi

import (
	"os"
	"testing"
)

// The requested quarterly index is part of the same native script as two
// half-year indices. Replay it from this analysis date's database snapshot.
func TestPineFiledQuarterlySource(t *testing.T) {
	f, _ := filedHalfYearFixture(t)
	q := f.pineBalanceQuery(t, "TWSE:2317", "TOTAL_EQUITY", "FQ", "2026-12-02")
	if q.Status != 200 || q.Body["unit"] != "TWD" {
		t.Fatalf("unexpected quarterly source: %+v", q)
	}
	items := q.Body["items"].([]any)
	if len(items) < 2 {
		t.Fatalf("expected at least two filed quarterly observations, received %d", len(items))
	}
	responses := []pineBalanceQuery{q}
	if capture := os.Getenv("PINE_FILED_QUARTER_CAPTURE"); capture != "" {
		writeBalanceQueries(t, capture, responses)
	} else {
		assertBalanceQuerySnapshot(t, "pine-site-taiwan-filed-source-20261203-quarter.json.gz", responses, reviewedQuarterlyEquity(t))
	}
}
