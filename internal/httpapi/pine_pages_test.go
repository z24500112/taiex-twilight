package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"testing"

	"twstock/internal/realtime"
)

// One calculation reads the minutes of a stock once for all its intervals,
// and every interval gets the candles it got when each read for itself.
func TestPineMinutePagesAreShared(t *testing.T) {
	snapshot, _ := loadPineMinuteSnapshot(t, "pine-site-taiwan-lower-timeframes-20261124.json.gz")
	f := recoverySetup(t)
	seedPineMinuteSnapshot(t, f, snapshot)
	var owner int64
	if err := f.app.S.DB.QueryRow(context.Background(), `SELECT min(id) FROM users WHERE status='active'`).Scan(&owner); err != nil {
		t.Fatal(err)
	}
	read, err := f.app.PineScreenReader()(context.Background(), owner)
	if err != nil {
		t.Fatal(err)
	}
	items := func(ctx context.Context, path string) []byte {
		t.Helper()
		status, body := read(ctx, path)
		var answer struct {
			Items json.RawMessage `json:"items"`
		}
		if err := json.Unmarshal(body, &answer); err != nil || status != 200 {
			t.Fatalf("%s: %d %v", path, status, err)
		}
		return answer.Items
	}
	paths := []string{}
	for _, symbol := range []string{"2330", "3321", "00662"} {
		for _, interval := range []int{15, 1, 5, 60, 1} {
			path := pineContinuousMinuteURL(symbol, snapshot.Cutoff, interval)
			paths = append(paths, path, path[:len(path)-len("&include_closing_auction=false")])
		}
	}
	apart := map[string][]byte{}
	for _, path := range paths {
		apart[path] = items(context.Background(), path)
		if len(apart[path]) < 1000 {
			t.Fatalf("%s: too few candles", path)
		}
	}
	one := realtime.WithPages(context.Background())
	for range 2 {
		for _, path := range paths {
			if !bytes.Equal(items(one, path), apart[path]) {
				t.Fatalf("%s: other candles from the shared minutes", path)
			}
		}
		// The second round has nothing left in the database to read.
		f.sql(t, `DELETE FROM official_minutes`)
		f.sql(t, `DELETE FROM sampled_minutes`)
	}
	if got := items(realtime.WithPages(context.Background()), paths[0]); string(got) != "[]" {
		t.Fatal("another calculation took the minutes of this one")
	}
}
