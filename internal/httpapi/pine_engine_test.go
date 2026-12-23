package httpapi

import (
	"context"
	"testing"

	"twstock/internal/pinenotify"
	"twstock/internal/pinescreen"
)

// The administrator chooses the engine of the script notifications; the
// scripts compared so far survive the change, and the service follows it
// from the next stock on.
func TestPineEngineSetting(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	const compared, other, build = "//@version=6\nindicator(\"a\")\nplot(close)", "//@version=6\nindicator(\"b\")\nplot(open)", "b01d"
	approved := pinenotify.Approved(f.app.S, build)
	expect := func(name string, first, second bool) {
		t.Helper()
		if approved(ctx, compared) != first || approved(ctx, other) != second {
			t.Fatal(name, approved(ctx, compared), approved(ctx, other))
		}
	}
	get := func() map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/admin/pine-engine", nil)
		if code != 200 {
			t.Fatal(code, out)
		}
		return out
	}
	if out := get(); out["mode"] != "auto" || out["alive"] != false || out["rust"] != "" || out["last"] != nil {
		t.Fatal("without a setting", out)
	}
	expect("nothing compared", false, false)

	for _, source := range []string{compared, other} {
		if _, err := f.app.S.DB.Exec(ctx, `INSERT INTO pine_notify_rules(user_id,name,source,universe,enabled) SELECT id,'r',$1,'{}',true FROM users LIMIT 1`, source); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.app.S.DB.Exec(ctx, `INSERT INTO settings(key,value) VALUES($1,jsonb_build_object('engine',$2::text,'scripts',jsonb_build_array($3::text)))`,
		pinenotify.EngineSetting, build, pinescreen.SourceHash(compared)); err != nil {
		t.Fatal(err)
	}
	if err := (&pinenotify.Worker{S: f.app.S, Rust: build}).Beat(ctx); err != nil {
		t.Fatal(err)
	}
	expect("auto", true, false)
	out := get()
	if scripts := out["scripts"].(map[string]any); out["alive"] != true || out["rust"] != build || scripts["enabled"] != float64(2) || scripts["enabled_compared"] != float64(1) {
		t.Fatal(out)
	}
	if other := pinenotify.Approved(f.app.S, "another build"); other(ctx, compared) {
		t.Fatal("a new build must be compared again")
	}

	put := func(mode string, want int) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, "PUT", "/admin/pine-engine", map[string]any{"mode": mode})
		if code != want {
			t.Fatal(mode, code, out)
		}
		return out
	}
	put("fast", 400)
	if out = put("javascript", 200); out["mode"] != "javascript" || out["updated_at"] == nil {
		t.Fatal(out)
	}
	expect("javascript", false, false)
	put("rust", 200)
	expect("rust", true, true)
	put("auto", 200)
	expect("auto again", true, false)
	if f.count(t, `SELECT count(*) FROM member_audit WHERE action='pine_engine'`) != 3 {
		t.Fatal("changes are not in the audit log")
	}
}
