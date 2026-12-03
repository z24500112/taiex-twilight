package provider

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestAPIErrorsAndHeaderOnlyToken(t *testing.T) {
	for _, tc := range []struct{ body, kind string }{
		{`{"status":402,"msg":"Requests reach the upper limit."}`, "quota"},
		{`{"status":403,"msg":"sponsor required"}`, "subscription"},
		{`{"status":401,"msg":"invalid token"}`, "auth"},
		{`{"status":429,"msg":"slow down"}`, "quota"},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer private-token" {
				t.Error("missing header")
			}
			if strings.Contains(r.URL.String(), "private-token") {
				t.Error("token leaked into URL")
			}
			w.Write([]byte(tc.body))
		}))
		c := New("private-token")
		c.BaseURL = srv.URL
		_, e := c.Fetch(context.Background(), "TaiwanStockPrice", "2330", "2021-10-27", "2021-10-27")
		var pe *Error
		if !errors.As(e, &pe) || pe.Kind != tc.kind {
			t.Errorf("got %v want %s", e, tc.kind)
		}
		srv.Close()
	}
}
func TestEmptyIsNotFailure(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"status":200,"msg":"success","data":[]}`))
	}))
	defer srv.Close()
	c := New("")
	c.BaseURL = srv.URL
	rows, e := c.Fetch(context.Background(), "test", "", "", "")
	if e != nil || len(rows) != 0 {
		t.Fatal(rows, e)
	}
}
