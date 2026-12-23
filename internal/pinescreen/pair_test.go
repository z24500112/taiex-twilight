package pinescreen

import (
	"context"
	"testing"
)

func TestPairGoesBackToTheJavaScriptEngine(t *testing.T) {
	rust := false
	pair := &Pair{Host: helperHost(nil), Rust: helperHost(append(hostEnv(), "PINE_TEST_KEPT=rust")),
		UseRust: func(context.Context) bool { return rust }}
	defer pair.Close()
	read := func(context.Context, string) (int, []byte) { return 200, []byte(`{}`) }
	run := func(symbol, engine, runtime string) {
		t.Helper()
		result, err := pair.Run(context.Background(), Job{Symbol: symbol}, read)
		if err != nil || result.Error != "" || result.Bars != 500 || result.Engine != engine || pair.Runtime() != runtime {
			t.Fatalf("%s: %v %+v by %q, runtime %q", symbol, err, result, result.Engine, pair.Runtime())
		}
	}
	run("2330", "", "helper-runtime")
	rust = true
	run("2330", "rust", "rust-engine-build")
	// A script it does not support, and one that ends its process.
	run("refused", "", "helper-runtime")
	run("crash", "", "helper-runtime")
	run("2317", "rust", "rust-engine-build")
	// Without the engine installed nothing changes.
	pair.Rust.Close()
	pair.Rust = nil
	run("2330", "", "helper-runtime")
}
