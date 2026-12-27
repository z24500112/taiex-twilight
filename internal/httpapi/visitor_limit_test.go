package httpapi

import (
	"fmt"
	"net/http/httptest"
	"testing"
)

// Behind the tunnel every visitor comes from the same address: one of them who
// keeps guessing must not keep everybody else from signing in.
func TestOneVisitorDoesNotLockOthersOut(t *testing.T) {
	s := &Server{}
	asks := func(action, tunnel, visitor string, most int) bool {
		r := httptest.NewRequest("POST", "/api/v1/auth/login", nil)
		r.RemoteAddr = tunnel
		if visitor != "" {
			r.Header.Set("CF-Connecting-IP", visitor)
		}
		return s.authIPLimit(r, action, most)
	}
	const tunnel = "172.18.0.1:40000"
	for i := range 50 {
		if asks("login", tunnel, "203.0.113.7", 50) {
			t.Fatal("stopped too early", i)
		}
	}
	if !asks("login", tunnel, "203.0.113.7", 50) {
		t.Fatal("one visitor may go on for ever")
	}
	if asks("login", tunnel, "198.51.100.9", 50) || asks("login", tunnel, "", 50) || asks("reset", tunnel, "203.0.113.7", 15) {
		t.Fatal("others, or other pages, are kept out as well")
	}
	// Whoever has one address of version 6 has the 64 bits below it.
	for i := range 51 {
		if got := asks("login", tunnel, fmt.Sprintf("2001:db8:1:2::%x", i+1), 50); got != (i == 50) {
			t.Fatal("the addresses of one network", i, got)
		}
	}
	// What is no address counts as no name at all, not as a new visitor each time.
	for i := range 11 {
		if got := asks("setup", tunnel, fmt.Sprint("somebody", i), 10); got != (i == 10) {
			t.Fatal("made-up names", i, got)
		}
	}
	// Without the tunnel the address itself counts, whatever the port.
	for i := range 11 {
		if got := asks("register", fmt.Sprintf("192.0.2.5:%d", 1000+i), "", 10); got != (i == 10) {
			t.Fatal("without the tunnel", i, got)
		}
	}
	// Many visitors together have twenty times as many.
	stopped := 0
	for i := range 250 {
		if asks("email-resend", tunnel, fmt.Sprintf("198.51.100.%d", i), 10) {
			stopped++
		}
	}
	if stopped != 50 {
		t.Fatal("all of them together", stopped)
	}
}
