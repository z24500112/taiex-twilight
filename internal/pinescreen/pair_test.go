package pinescreen

import (
	"context"
	"testing"
)

func TestPairGoesBackToTheJavaScriptEngine(t *testing.T) {
	approved := false
	pair := &Pair{Host: helperHost(nil), Rust: helperHost(append(hostEnv(), "PINE_TEST_KEPT=rust")),
		Approved: func(_ context.Context, source string) bool { return approved && source == "compared" }}
	defer pair.Close()
	read := func(context.Context, string) (int, []byte) { return 200, []byte(`{}`) }
	run := func(source, symbol, engine, runtime string) {
		t.Helper()
		result, err := pair.Run(context.Background(), Job{Source: source, Symbol: symbol}, read)
		if err != nil || result.Error != "" || result.Bars != 500 || result.Engine != engine || pair.Runtime() != runtime {
			t.Fatalf("%s on %s: %v %+v by %q, runtime %q", source, symbol, err, result, result.Engine, pair.Runtime())
		}
	}
	run("compared", "2330", "", "helper-runtime")
	approved = true
	run("compared", "2330", "rust", "rust-engine-build")
	run("another", "2330", "", "helper-runtime")
	// A script it does not support, and one that ends its process.
	run("compared", "refused", "", "helper-runtime")
	run("compared", "crash", "", "helper-runtime")
	run("compared", "2317", "rust", "rust-engine-build")
	// Without the engine installed nothing changes.
	pair.Rust.Close()
	pair.Rust = nil
	run("compared", "2330", "", "helper-runtime")
}
