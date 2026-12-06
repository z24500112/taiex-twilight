package pinescreen

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"
)

const helperScript = "pine-host-helper"

// The test binary stands in for Node: started as the host's script it speaks
// the host's JSON lines. As a test of its own it does nothing.
func TestHostProcess(t *testing.T) {
	if flag.NArg() == 0 || flag.Arg(flag.NArg()-1) != helperScript {
		return
	}
	out := bufio.NewWriter(os.Stdout)
	say := func(v any) {
		line, _ := json.Marshal(v)
		out.Write(append(line, '\n'))
		out.Flush()
	}
	say(map[string]any{"kind": "ready", "runtime": "helper-runtime"})
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 1<<20), 1<<20)
	next := func() map[string]any {
		if !in.Scan() {
			os.Exit(0)
		}
		var m map[string]any
		json.Unmarshal(in.Bytes(), &m)
		return m
	}
	for {
		run := next()
		if run["kind"] != "run" {
			continue
		}
		symbol, _ := run["symbol"].(string)
		switch symbol {
		case "slow":
			time.Sleep(time.Minute)
		case "gone":
			os.Exit(3)
		}
		say(map[string]any{"kind": "read", "id": 7, "path": "/prices/" + symbol})
		data := next()
		body, _ := json.Marshal(data["body"])
		result := map[string]any{"kind": "result", "id": run["id"], "ms": 5, "bars": 500,
			// What the process can see of the worker's environment.
			"ticker": os.Getenv("DATABASE_URL") + "|" + os.Getenv("PINE_TEST_KEPT")}
		if run["labels"] == true {
			result["labels"] = []map[string]any{{"text": "帶量主攻\n底部翻多", "tooltip": string(body), "xloc": "bar_index", "x": 499},
				{"text": "買", "xloc": "bar_time", "x": 1764806400000.0}}
			result["requests"] = []map[string]any{{"symbol": "TWSE:" + symbol, "timeframe": "1", "rows": 0}}
		}
		say(result)
	}
}

func helperHost(env []string) *Host {
	return &Host{Node: os.Args[0], Args: []string{"-test.run=^TestHostProcess$", "--"}, Script: helperScript, Env: env}
}

func TestHostRunReportsTheLastBarLabels(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://secret")
	host := helperHost(nil)
	defer host.Close()
	var paths []string
	read := func(_ context.Context, path string) (int, []byte) {
		paths = append(paths, path)
		return 200, []byte(`{"items":[1]}`)
	}
	result, err := host.Run(context.Background(), Job{Source: "//@version=6", Symbol: "2330", Timeframe: "1D", Date: "2026-12-04", Bars: 500, Labels: true}, read)
	if err != nil || result.Error != "" {
		t.Fatal(err, result.Error)
	}
	if len(paths) != 1 || paths[0] != "/prices/2330" {
		t.Fatalf("reads %v", paths)
	}
	if len(result.Labels) != 2 || result.Labels[0].Text != "帶量主攻\n底部翻多" || result.Labels[0].Tooltip != `{"items":[1]}` ||
		result.Labels[0].XLoc != "bar_index" || result.Labels[0].X != 499 || result.Labels[1].XLoc != "bar_time" {
		t.Fatalf("labels %+v", result.Labels)
	}
	if len(result.Requests) != 1 || result.Requests[0] != (Request{Symbol: "TWSE:2330", Timeframe: "1", Rows: 0}) {
		t.Fatalf("requests %+v", result.Requests)
	}
	if host.Runtime() != "helper-runtime" {
		t.Fatal(host.Runtime())
	}
	// The member's script runs in this process: it sees none of the worker's secrets.
	if result.Ticker != "|" {
		t.Fatalf("the host inherited the environment: %q", result.Ticker)
	}
	// Without Labels the result is the screener's.
	plain, err := host.Run(context.Background(), Job{Symbol: "2317"}, read)
	if err != nil || plain.Labels != nil || plain.Requests != nil {
		t.Fatal(err, plain)
	}
}

func TestHostEnvironmentIsTheCallersWhenGiven(t *testing.T) {
	host := helperHost(append(hostEnv(), "PINE_TEST_KEPT=yes"))
	defer host.Close()
	result, err := host.Run(context.Background(), Job{Symbol: "2330"}, func(context.Context, string) (int, []byte) { return 200, []byte(`{}`) })
	if err != nil || result.Ticker != "|yes" {
		t.Fatal(err, result.Ticker)
	}
}

func TestHostStartsAgainAfterATimeoutOrAnExit(t *testing.T) {
	host := helperHost(nil)
	host.Limit = 300 * time.Millisecond
	defer host.Close()
	read := func(context.Context, string) (int, []byte) { return 200, []byte(`{}`) }
	slow, err := host.Run(context.Background(), Job{Symbol: "slow"}, read)
	if err != nil || !strings.Contains(slow.Error, "逾時") {
		t.Fatal(err, slow.Error)
	}
	if _, err = host.Run(context.Background(), Job{Symbol: "gone"}, read); !errors.Is(err, ErrStopped) {
		t.Fatal(err)
	}
	again, err := host.Run(context.Background(), Job{Symbol: "2330"}, read)
	if err != nil || again.Error != "" || again.Bars != 500 {
		t.Fatal(err, fmt.Sprintf("%+v", again))
	}
}
