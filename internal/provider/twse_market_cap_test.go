package provider

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestParseMarketCapsOfficialSnapshot(t *testing.T) {
	// The homepage response of 2026-12-04, as fetched (SHA-256 recorded by the handoff).
	b, e := os.ReadFile("testdata/twse_home_values_20261204.json")
	if e != nil {
		t.Fatal(e)
	}
	w, e := ParseMarketCaps(b)
	if e != nil {
		t.Fatal(e)
	}
	if w.SHA256 != "2e314f150079dc01b4d7268f355f1bc80241eb6c1d14ba9b4cdae81059377727" || w.Anchor != "2026-12-04" {
		t.Fatalf("snapshot %s anchored %s", w.SHA256, w.Anchor)
	}
	want := map[string]float64{"2026-11-28": 0, "2026-12-02": 1351535.17, "2026-12-03": 1377576.99, "2026-12-04": 1342617.01}
	for day, v := range want {
		got, ok := w.Values[day]
		if v == 0 {
			if ok {
				t.Errorf("%s is outside the window but parsed as %v", day, got)
			}
			continue
		}
		if got != v {
			t.Errorf("%s = %v, want %v", day, got, v)
		}
	}
	if len(w.Values) != 5 {
		t.Errorf("window has %d days", len(w.Values))
	}
}

func TestParseMarketCapsAnchors(t *testing.T) {
	ok := `{"market":[["12/02",1351535.17],["12/03",1377576.99],["12/04",1342617.01]],"trading":{"day":[["20261204"]]},"ranking":{"market":[{"DATE":"115/12/04"}]}}`
	if w, e := ParseMarketCaps([]byte(ok)); e != nil || w.Values["2026-12-04"] != 1342617.01 {
		t.Fatalf("%v %v", w, e)
	}
	rollover := `{"market":[["12/31",100],["01/04",101]],"trading":{"day":[["20270104"]]}}`
	if w, e := ParseMarketCaps([]byte(rollover)); e != nil || w.Values["2026-12-31"] != 100 || w.Values["2027-01-04"] != 101 {
		t.Fatalf("year rollover: %v %v", w, e)
	}
	for name, bad := range map[string]string{
		"no anchor":            `{"market":[["12/04",1]]}`,
		"anchors disagree":     strings.Replace(ok, "115/12/04", "115/12/03", 1),
		"newest is not anchor": `{"market":[["12/03",1]],"trading":{"day":[["20261204"]]}}`,
		"row after anchor":     `{"market":[["12/04",1],["2026/12/05",1]],"trading":{"day":[["20261204"]]}}`,
		"duplicate day":        `{"market":[["12/04",1],["12/04",2]],"trading":{"day":[["20261204"]]}}`,
		"non-positive value":   `{"market":[["12/04",0]],"trading":{"day":[["20261204"]]}}`,
		"empty":                `{"market":[],"trading":{"day":[["20261204"]]}}`,
	} {
		if _, e := ParseMarketCaps([]byte(bad)); e == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestMarketCapsRefusesRedirect(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, r.URL.Path, http.StatusPermanentRedirect)
	}))
	defer srv.Close()
	o := NewOfficial()
	o.HTTP.Transport = rewriteTransport{target: srv.URL}
	if _, e := o.MarketCaps(context.Background()); e == nil || !strings.Contains(e.Error(), "308") {
		t.Fatalf("redirect accepted: %v", e)
	}
}

type rewriteTransport struct{ target string }

func (t rewriteTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	u := *r.URL
	target, _ := http.NewRequest(r.Method, t.target+u.Path, nil)
	target = target.WithContext(r.Context())
	target.Header = r.Header
	return http.DefaultTransport.RoundTrip(target)
}
