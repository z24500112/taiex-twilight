package httpapi

import (
	"reflect"
	"testing"
)

// The market list's columns follow the member from device to device: unset
// until arranged, kept in the member's order, checked for their shape only,
// and private to each member.
func TestMarketColumnsPreferenceFollowsTheMember(t *testing.T) {
	f := recoverySetup(t)
	call := func(method string, body any, want int) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, method, "/preferences/market-columns", body)
		if code != want {
			t.Fatalf("%s %v: %d %v", method, body, code, out)
		}
		return out
	}
	if out := call("GET", nil, 200); out["columns"] != nil {
		t.Fatal("a member who never arranged the columns has none", out)
	}
	arranged := []any{
		map[string]any{"key": "ft5", "visible": true},
		map[string]any{"key": "close", "visible": true},
		map[string]any{"key": "trust5", "visible": false},
	}
	call("PUT", map[string]any{"columns": arranged}, 200)
	if out := call("GET", nil, 200); !reflect.DeepEqual(out["columns"], arranged) {
		t.Fatal(out)
	}
	for _, bad := range []any{
		map[string]any{"columns": []any{}},
		map[string]any{"columns": []any{map[string]any{"key": "close"}}},
		map[string]any{"columns": []any{map[string]any{"key": "Close!", "visible": true}}},
		map[string]any{"columns": []any{map[string]any{"key": "close", "visible": true}, map[string]any{"key": "close", "visible": false}}},
		map[string]any{"columns": arranged, "extra": 1},
	} {
		call("PUT", bad, 400)
	}
	if out := call("GET", nil, 200); !reflect.DeepEqual(out["columns"], arranged) {
		t.Fatal("a refused value changed the columns", out)
	}
	// Another member's columns are their own.
	f.sql(t, `INSERT INTO users(username,password_hash,display_name,status,role) VALUES('another','unused','another','active','member')`)
	f.sql(t, `INSERT INTO user_market_columns(user_id,columns) SELECT id,'[{"key":"close","visible":false}]' FROM users WHERE username='another'`)
	if out := call("GET", nil, 200); !reflect.DeepEqual(out["columns"], arranged) {
		t.Fatal(out)
	}
	if f.count(t, `SELECT count(*) FROM user_market_columns`) != 2 {
		t.Fatal("rows")
	}
}
