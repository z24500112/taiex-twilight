package httpapi

import (
	"bytes"
	"encoding/json"
	"testing"
)

func TestPineScriptNameInputCalendars(t *testing.T) {
	f := recoverySetup(t)
	digest := seedPineVolumeEvidence(t, f)
	var saved struct {
		InputSHA256 string                     `json:"input_sha256"`
		Responses   map[string]json.RawMessage `json:"responses"`
	}
	decodePineMinuteSnapshot(t, "pine-site-taiwan-script-name-calendars-20261202.json.gz", &saved)
	if digest != saved.InputSHA256 || len(saved.Responses) != 2 {
		t.Fatal("weekly and monthly calendars must use the stock replay's input snapshot")
	}
	for _, path := range []string{
		"/pine-calendar?history=all&from=2026-07-27&to=2026-12-06",
		"/pine-calendar?history=all&from=2026-07-03&to=2026-12-31",
	} {
		status, payload := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		actual, err := json.Marshal(payload)
		if status != 200 || err != nil || !bytes.Equal(actual, saved.Responses[path]) {
			t.Fatalf("stock period calendar differs for %s (HTTP %d, %v)", path, status, err)
		}
	}
}
