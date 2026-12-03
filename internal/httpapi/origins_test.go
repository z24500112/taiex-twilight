package httpapi

import (
	"net/http/httptest"
	"testing"
)

func TestDualOriginsAndCookies(t *testing.T) {
	s := &Server{PublicOrigin: "https://stock.z24500112.tw", AdditionalOrigins: []string{"http://localhost:8080", "http://127.0.0.1:8080"}}
	if err := s.ValidateOrigins(); err != nil {
		t.Fatal(err)
	}
	for _, v := range []struct {
		host, origin string
		want         int
		secure       bool
	}{
		{"stock.z24500112.tw", "https://stock.z24500112.tw", 404, true},
		{"localhost:8080", "http://localhost:8080", 404, false},
		{"127.0.0.1:8080", "http://127.0.0.1:8080", 404, false},
		{"stock.z24500112.tw", "http://localhost:8080", 403, true},
		{"localhost:8080", "https://stock.z24500112.tw", 403, false},
		{"localhost:8080", "http://127.0.0.1:8080", 403, false},
		{"evil.example", "https://stock.z24500112.tw", 403, false},
		{"localhost:9090", "http://localhost:9090", 403, false},
	} {
		r := httptest.NewRequest("POST", "http://"+v.host+"/api/v1/not-a-route", nil)
		r.Header.Set("Origin", v.origin)
		r.Header.Set("X-Forwarded-Host", "evil.example")
		r.Header.Set("X-Forwarded-Proto", "https")
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r)
		if w.Code != v.want {
			t.Fatalf("%s / %s: %d", v.host, v.origin, w.Code)
		}
		c := httptest.NewRecorder()
		s.emailCookieSet(c, r, "fixture")
		cookies := c.Result().Cookies()
		if len(cookies) != 1 || cookies[0].Secure != v.secure || cookies[0].Domain != "" || !cookies[0].HttpOnly {
			t.Fatal("cookie isolation")
		}
		if s.canonicalOrigin(r) != "https://stock.z24500112.tw" {
			t.Fatal("mail origin trusted request")
		}
	}
	for _, extra := range []string{"http://stock.z24500112.tw", "https://bad.example/path", "https://user:pass@bad.example", "https://bad.example?x=1"} {
		s.AdditionalOrigins = []string{extra}
		if s.ValidateOrigins() == nil {
			t.Fatalf("accepted invalid config %s", extra)
		}
	}
}
