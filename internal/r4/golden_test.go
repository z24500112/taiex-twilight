package r4

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"sort"
	"testing"
)

// The golden comparison needs the user's handoff package and the reference
// readings produced from it; neither is in the repository. Set
// R4_HANDOFF_ZIP to the zip and R4_GOLDEN_PAYLOADS to the JSON lines of the
// reference projection of every evaluated day.
func loadHandoff(t *testing.T) *Handoff {
	t.Helper()
	path := os.Getenv("R4_HANDOFF_ZIP")
	if path == "" {
		t.Skip("R4_HANDOFF_ZIP is not set")
	}
	f, e := os.Open(path)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { f.Close() })
	st, _ := f.Stat()
	h, e := ReadHandoff(f, st.Size())
	if e != nil {
		t.Fatal(e)
	}
	return h
}

// compared lists the published fields that must equal the reference.
var compared = []string{"legacyExcel", "stateCode", "scope", "crashActive", "risk", "r4", "history", "evidence"}
var comparedData = []string{"status", "complete", "signalsEvaluated", "lastCompleteAsOf", "missingFields", "qualityNotes"}

func generic(t *testing.T, v any) map[string]any {
	t.Helper()
	b, e := json.Marshal(v)
	if e != nil {
		t.Fatal(e)
	}
	var out map[string]any
	if e = json.Unmarshal(b, &out); e != nil {
		t.Fatal(e)
	}
	return out
}

// difference names the first path where two decoded JSON values differ.
func difference(path string, want, got any) string {
	switch w := want.(type) {
	case map[string]any:
		g, ok := got.(map[string]any)
		if !ok {
			return fmt.Sprintf("%s: want object, got %v", path, got)
		}
		keys := map[string]bool{}
		for k := range w {
			keys[k] = true
		}
		for k := range g {
			keys[k] = true
		}
		names := make([]string, 0, len(keys))
		for k := range keys {
			names = append(names, k)
		}
		sort.Strings(names)
		for _, k := range names {
			if d := difference(path+"."+k, w[k], g[k]); d != "" {
				return d
			}
		}
		return ""
	case []any:
		g, ok := got.([]any)
		if !ok || len(g) != len(w) {
			return fmt.Sprintf("%s: want %v, got %v", path, want, got)
		}
		for i := range w {
			if d := difference(fmt.Sprintf("%s[%d]", path, i), w[i], g[i]); d != "" {
				return d
			}
		}
		return ""
	}
	if !reflect.DeepEqual(want, got) {
		return fmt.Sprintf("%s: want %v, got %v", path, want, got)
	}
	return ""
}

func TestGoldenReadings(t *testing.T) {
	h := loadHandoff(t)
	path := os.Getenv("R4_GOLDEN_PAYLOADS")
	if path == "" {
		t.Skip("R4_GOLDEN_PAYLOADS is not set")
	}
	res, e := Compute(h.Rows)
	if e != nil {
		t.Fatal(e)
	}
	f, e := os.Open(path)
	if e != nil {
		t.Fatal(e)
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 1<<20), 1<<24)
	count, failures := 0, 0
	for scanner.Scan() {
		var want map[string]any
		if e = json.Unmarshal(scanner.Bytes(), &want); e != nil {
			t.Fatal(e)
		}
		date := want["asOf"].(string)
		p, e := res.Payload(date, h.Labels)
		if e != nil {
			t.Fatalf("%s: %v", date, e)
		}
		got := generic(t, p)
		count++
		for _, k := range compared {
			if d := difference(k, want[k], got[k]); d != "" {
				failures++
				if failures <= 20 {
					t.Errorf("%s %s", date, d)
				}
			}
		}
		wantData, gotData := want["data"].(map[string]any), got["data"].(map[string]any)
		if date == FrozenThrough {
			// The reference's last day carries the notes of its own source
			// snapshot (how the handoff rebuilt 12/2–12/4), not rule output.
			delete(wantData, "qualityNotes")
			delete(gotData, "qualityNotes")
		}
		for _, k := range comparedData {
			if d := difference("data."+k, wantData[k], gotData[k]); d != "" {
				failures++
				if failures <= 20 {
					t.Errorf("%s %s", date, d)
				}
			}
		}
	}
	if e = scanner.Err(); e != nil {
		t.Fatal(e)
	}
	if count != len(res.Dates()) {
		t.Errorf("reference has %d days, engine %d", count, len(res.Dates()))
	}
	t.Logf("compared %d days, %d differences", count, failures)
}

// TestGoldenScenarios appends days after the accepted history (the real
// 12/7 and synthetic paths) and compares every new day with the reference
// engine run on the same rows. R4_SCENARIOS holds the appended rows by
// scenario, R4_SCENARIO_RESULTS the reference readings.
func TestGoldenScenarios(t *testing.T) {
	h := loadHandoff(t)
	rowsPath, resultsPath := os.Getenv("R4_SCENARIOS"), os.Getenv("R4_SCENARIO_RESULTS")
	if rowsPath == "" || resultsPath == "" {
		t.Skip("R4_SCENARIOS or R4_SCENARIO_RESULTS is not set")
	}
	var scenarios map[string][]Row
	var results map[string]struct {
		Error    string                    `json:"error"`
		Payloads map[string]map[string]any `json:"payloads"`
	}
	for path, v := range map[string]any{rowsPath: &scenarios, resultsPath: &results} {
		b, e := os.ReadFile(path)
		if e != nil {
			t.Fatal(e)
		}
		if e = json.Unmarshal(b, v); e != nil {
			t.Fatal(e)
		}
	}
	names := make([]string, 0, len(scenarios))
	for name := range scenarios {
		names = append(names, name)
	}
	sort.Strings(names)
	readings, days, failures := map[string]int{}, 0, 0
	for _, name := range names {
		want := results[name]
		rows := append(append([]Row{}, h.Rows...), scenarios[name]...)
		res, e := Compute(rows)
		if want.Error != "" {
			if e == nil {
				t.Errorf("%s: reference rejected the rows (%s), engine accepted them", name, want.Error)
			}
			continue
		}
		if e != nil {
			t.Fatalf("%s: %v", name, e)
		}
		for _, r := range scenarios[name] {
			p, e := res.Payload(r.Date, h.Labels)
			if e != nil {
				t.Fatalf("%s %s: %v", name, r.Date, e)
			}
			got, ref := generic(t, p), want.Payloads[r.Date]
			days++
			readings[p.R4.MainReading]++
			for _, k := range compared {
				if d := difference(k, ref[k], got[k]); d != "" {
					failures++
					if failures <= 20 {
						t.Errorf("%s %s %s", name, r.Date, d)
					}
				}
			}
		}
	}
	t.Logf("compared %d scenarios, %d days, %d differences; readings %v", len(names), days, failures, readings)
}
