package httpapi

import "testing"

// The colour theme follows the member from device to device: unset until
// chosen, one of three values, and private to each member.
func TestThemePreferenceFollowsTheMember(t *testing.T) {
	f := recoverySetup(t)
	call := func(method string, body any, want int) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, method, "/preferences/theme", body)
		if code != want {
			t.Fatalf("%s %v: %d %v", method, body, code, out)
		}
		return out
	}
	if out := call("GET", nil, 200); out["theme"] != nil {
		t.Fatal("a member who never chose has no theme", out)
	}
	call("PUT", map[string]any{"theme": "light"}, 200)
	if out := call("GET", nil, 200); out["theme"] != "light" {
		t.Fatal(out)
	}
	call("PUT", map[string]any{"theme": "system"}, 200)
	if out := call("GET", nil, 200); out["theme"] != "system" {
		t.Fatal(out)
	}
	for _, bad := range []any{map[string]any{"theme": "blue"}, map[string]any{"theme": ""}, map[string]any{"theme": "dark", "extra": 1}} {
		call("PUT", bad, 400)
	}
	if out := call("GET", nil, 200); out["theme"] != "system" {
		t.Fatal("a refused value changed the theme", out)
	}
	// Another member's choice is their own.
	f.sql(t, `INSERT INTO users(username,password_hash,display_name,status,role) VALUES('another','unused','another','active','member')`)
	f.sql(t, `INSERT INTO user_ui_preferences(user_id,theme) SELECT id,'dark' FROM users WHERE username='another'`)
	if out := call("GET", nil, 200); out["theme"] != "system" {
		t.Fatal(out)
	}
	if f.count(t, `SELECT count(*) FROM user_ui_preferences`) != 2 {
		t.Fatal("rows")
	}
}
