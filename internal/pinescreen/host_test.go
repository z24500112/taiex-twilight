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
	// As the process of the Rust engine it cannot run every script.
	rust, runtime := os.Getenv("PINE_TEST_KEPT") == "rust", "helper-runtime"
	if rust {
		runtime = "engine-build"
	}
	say(map[string]any{"kind": "ready", "runtime": runtime})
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
		if run["kind"] == "analyze" {
			source, _ := run["source"].(string)
			analysis := map[string]any{"kind": "analysis", "id": run["id"], "ms": 3}
			switch {
			case strings.Contains(source, "broken"):
				analysis["error"] = "第 3 行：語法錯誤"
			case strings.Contains(source, "import"):
				say(map[string]any{"kind": "read", "id": 9, "path": "/pine-libraries/TradingView/ta/14"})
				library, _ := json.Marshal(next()["body"])
				analysis["title"], analysis["sinks"], analysis["dynamic"] = string(library), 2, true
				analysis["candidates"] = []map[string]any{{"text": "帶量主攻", "kinds": []string{"label"}, "lines": []int{12, 30}, "dynamic": false},
					{"text": "分數:", "kinds": []string{"label", "shape"}, "lines": []int{40}, "dynamic": true}}
			default:
				analysis["sinks"], analysis["dynamic"] = 0, false
			}
			say(analysis)
			continue
		}
		if run["kind"] != "run" {
			continue
		}
		symbol, _ := run["symbol"].(string)
		switch symbol {
		case "slow":
			time.Sleep(time.Minute)
		case "gone":
			os.Exit(3)
		case "refused":
			if rust {
				say(map[string]any{"kind": "result", "id": run["id"], "ms": 1, "error": "not supported yet: a feature"})
				continue
			}
		case "crash":
			if rust {
				os.Exit(101)
			}
		}
		say(map[string]any{"kind": "read", "id": 7, "path": "/prices/" + symbol})
		data := next()
		body, _ := json.Marshal(data["body"])
		// The time allowed for the stock comes back as the time taken.
		taken := 5.
		if limit, asked := run["limit"].(float64); asked {
			taken = limit
		}
		result := map[string]any{"kind": "result", "id": run["id"], "ms": taken, "bars": 500,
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
	result, err := host.Run(context.Background(), Job{Source: "//@version=6", Symbol: "2330", Timeframe: "1D", Date: "2026-12-04", Bars: 500, Labels: true, Limit: 360}, read)
	if err != nil || result.Error != "" {
		t.Fatal(err, result.Error)
	}
	// A longer limit for the stock reaches the process; without one it keeps its own.
	if result.MS != 360 {
		t.Fatalf("limit not passed: %d", result.MS)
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

func TestHostAnalyzeReadsWhatAScriptCanDraw(t *testing.T) {
	host := helperHost(nil)
	defer host.Close()
	var paths []string
	read := func(_ context.Context, path string) (int, []byte) {
		paths = append(paths, path)
		return 200, []byte(`{"source":"library"}`)
	}
	found, err := host.Analyze(context.Background(), "//@version=6\nimport TradingView/ta/14", read)
	if err != nil || found.Error != "" {
		t.Fatal(err, found.Error)
	}
	if len(paths) != 1 || paths[0] != "/pine-libraries/TradingView/ta/14" || found.Title != `{"source":"library"}` {
		t.Fatalf("reads %v title %q", paths, found.Title)
	}
	if found.Sinks != 2 || !found.Dynamic || len(found.Candidates) != 2 || found.Candidates[0].Text != "帶量主攻" ||
		len(found.Candidates[0].Lines) != 2 || found.Candidates[0].Lines[1] != 30 || found.Candidates[0].Dynamic ||
		len(found.Candidates[1].Kinds) != 2 || !found.Candidates[1].Dynamic {
		t.Fatalf("%+v", found)
	}
	// A script that does not compile is the script's matter, not the process's.
	broken, err := host.Analyze(context.Background(), "broken", read)
	if err != nil || broken.Error != "第 3 行：語法錯誤" {
		t.Fatal(err, broken)
	}
	// A script without texts has an empty list, not a missing one.
	plain, err := host.Analyze(context.Background(), "plot(close)", read)
	if err != nil || plain.Error != "" || plain.Candidates == nil || len(plain.Candidates) != 0 || plain.Sinks != 0 {
		t.Fatal(err, plain)
	}
	// The same process goes on to calculate stocks.
	result, err := host.Run(context.Background(), Job{Symbol: "2330", Labels: true}, read)
	if err != nil || len(result.Labels) != 2 {
		t.Fatal(err, result)
	}
}
