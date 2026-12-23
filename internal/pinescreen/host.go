// Package pinescreen runs the Pine Screener: a member's v6 indicator on each
// stock of a screening run, as TradingView's Pine Screener does. The script
// runs in Node with the stock page's Pine worker (web/src/pine-screen-host.ts),
// which reads its candles and events through the site's own API routes,
// answered here in process as the run's owner.
package pinescreen

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

// Reader answers one GET under /api/v1 (path without that prefix).
type Reader func(ctx context.Context, path string) (status int, body []byte)

type Job struct {
	Source       string         `json:"source"`
	Symbol       string         `json:"symbol"`
	Timeframe    string         `json:"timeframe"`
	Date         string         `json:"date"`
	Bars         int            `json:"bars"`
	Inputs       map[string]any `json:"inputs,omitempty"`
	RequestLimit int            `json:"requestLimit,omitempty"`
	// Labels asks for the texts on the last closed bar (Result.Labels) and
	// the bars each request for other candles returned (Result.Requests).
	Labels bool `json:"labels,omitempty"`
	// Limit is the seconds the script may take on this stock, in place of the
	// stock page's 120. Host.Limit must allow for it.
	Limit int `json:"limit,omitempty"`
	// Now is what time it is for the script (timenow), in milliseconds, to
	// calculate a past run again. Zero is the clock's.
	Now int64 `json:"now,omitempty"`
}

// Label is a text the chart shows on the last bar or to its right: a
// label.new() label, or the marker of a plotshape() or plotchar().
type Label struct {
	Text    string  `json:"text"`
	Tooltip string  `json:"tooltip,omitempty"`
	XLoc    string  `json:"xloc"`
	X       float64 `json:"x"`
}

// Request is the bars a script received for another symbol or timeframe.
type Request struct {
	Symbol    string `json:"symbol"`
	Timeframe string `json:"timeframe"`
	Rows      int    `json:"rows"`
}

type Plot struct {
	ID        string   `json:"id"`
	Title     string   `json:"title"`
	Screener  bool     `json:"screener"`
	Precision *int     `json:"precision,omitempty"`
	Format    string   `json:"format,omitempty"`
	Value     *float64 `json:"value"`
	Previous  *float64 `json:"previous"`
}

type Alert struct {
	Title    string `json:"title"`
	Value    bool   `json:"value"`
	Previous *bool  `json:"previous"`
}

// Candle is one of the last bars the screener compares outputs with.
type Candle struct {
	Time   int64    `json:"time"`
	Open   *float64 `json:"open"`
	High   *float64 `json:"high"`
	Low    *float64 `json:"low"`
	Close  *float64 `json:"close"`
	Volume *float64 `json:"volume"`
}

// Result is one stock's calculation: its last bar, or the script's error.
type Result struct {
	// "rust" for a run of the Rust engine (Pair).
	Engine string          `json:"-"`
	MS     int             `json:"ms"`
	Error  string          `json:"error,omitempty"`
	Ticker string          `json:"ticker,omitempty"`
	Time   int64           `json:"time,omitempty"`
	Bars   int             `json:"bars,omitempty"`
	Format json.RawMessage `json:"format,omitempty"`
	Bar    *Candle         `json:"bar,omitempty"`
	// The bar before, for the crossing filters.
	PreviousBar *Candle `json:"previous_bar,omitempty"`
	Plots       []Plot  `json:"plots,omitempty"`
	Alerts      []Alert `json:"alerts,omitempty"`
	// Set for a Job with Labels.
	Labels   []Label   `json:"labels,omitempty"`
	Requests []Request `json:"requests,omitempty"`
}

type message struct {
	Kind    string `json:"kind"`
	ID      int64  `json:"id"`
	Path    string `json:"path"`
	Runtime string `json:"runtime"`
	Result
}

// Host is one Node process running pine-screen-host.cjs, started on first
// use and again after it stops. It calculates one stock at a time.
type Host struct {
	Node, Script string
	// Engine is the Rust Pine engine's program (pine-rs/pine-host), for a
	// process that runs scripts in it instead of its JavaScript engine. Such
	// a process only runs scripts: it reads neither inputs nor texts.
	Engine string
	// Args go to Node before the script, such as its permission flags.
	Args []string
	// Env is the process's environment. Nil passes only what Node needs to
	// start: a member's script runs in the process, which must not inherit the
	// database address or any other secret of the worker.
	Env []string
	// The longest one stock may take, its data reads included.
	Limit time.Duration

	mu      sync.Mutex
	cmd     *exec.Cmd
	in      io.WriteCloser
	lines   chan []byte
	runtime string
	seq     int64
}

var ErrStopped = errors.New("Pine 選股執行環境已停止")

// hostEnv is the worker's environment a Node process needs: where programs
// and temporary files are, the time zone and the locale.
func hostEnv() []string {
	env := []string{}
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		switch strings.ToUpper(name) {
		case "PATH", "TZ", "LANG", "LC_ALL", "HOME", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "WINDIR":
			env = append(env, entry)
		}
	}
	return env
}

func (h *Host) start() error {
	args := append(append([]string{}, h.Args...), h.Script)
	if h.Engine != "" {
		args = append(args, h.Engine)
	}
	cmd := exec.Command(h.Node, args...)
	cmd.Env = h.Env
	if cmd.Env == nil {
		cmd.Env = hostEnv()
	}
	cmd.Stderr = os.Stderr
	in, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err = cmd.Start(); err != nil {
		return fmt.Errorf("無法啟動 Pine 選股執行環境：%w", err)
	}
	lines := make(chan []byte, 16)
	go func() {
		defer close(lines)
		reader := bufio.NewReaderSize(out, 1<<20)
		for {
			line, err := reader.ReadBytes('\n')
			if len(line) > 1 {
				lines <- line
			}
			if err != nil {
				cmd.Wait()
				return
			}
		}
	}()
	h.cmd, h.in, h.lines = cmd, in, lines
	select {
	case line, ok := <-lines:
		var ready message
		if ok && json.Unmarshal(line, &ready) == nil && ready.Kind == "ready" {
			h.runtime = ready.Runtime
			return nil
		}
	case <-time.After(time.Minute):
	}
	h.stop()
	return fmt.Errorf("Pine 選股執行環境沒有回應")
}

func (h *Host) stop() {
	if h.cmd != nil && h.cmd.Process != nil {
		h.cmd.Process.Kill()
	}
	if h.in != nil {
		h.in.Close()
	}
	h.cmd, h.in, h.lines = nil, nil, nil
}

// Close stops the Node process.
func (h *Host) Close() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.stop()
}

// Runtime is the sha256 of the engine the process runs: the pine-runtime.js
// it loaded, or the program Engine names.
func (h *Host) Runtime() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.runtime
}

func (h *Host) send(v any) error {
	line, err := json.Marshal(v)
	if err != nil {
		return err
	}
	_, err = h.in.Write(append(line, '\n'))
	return err
}

// errLimit ends an exchange the process did not answer within Limit.
var errLimit = errors.New("Pine 執行逾時")

// exchange sends one request and answers the process's reads until its reply
// of the given kind arrives. The caller holds the lock.
func (h *Host) exchange(ctx context.Context, request func(id int64) any, reply string, read Reader) ([]byte, error) {
	if h.cmd == nil {
		if err := h.start(); err != nil {
			return nil, err
		}
	}
	limit := h.Limit
	if limit <= 0 {
		limit = 3 * time.Minute
	}
	deadline := time.NewTimer(limit)
	defer deadline.Stop()
	h.seq++
	id := h.seq
	if err := h.send(request(id)); err != nil {
		h.stop()
		return nil, ErrStopped
	}
	for {
		select {
		case <-ctx.Done():
			// The process may still be reading for this stock: start afresh.
			h.stop()
			return nil, ctx.Err()
		case <-deadline.C:
			h.stop()
			return nil, errLimit
		case line, ok := <-h.lines:
			if !ok {
				h.stop()
				return nil, ErrStopped
			}
			var m message
			if err := json.Unmarshal(line, &m); err != nil {
				h.stop()
				return nil, fmt.Errorf("Pine 選股執行環境回應格式異常：%w", err)
			}
			switch m.Kind {
			case "read":
				status, body := read(ctx, m.Path)
				if !json.Valid(body) {
					status, body = 502, []byte(`{"error":"資料回應格式異常"}`)
				}
				if err := h.send(map[string]any{"kind": "data", "id": m.ID, "status": status, "body": json.RawMessage(body)}); err != nil {
					h.stop()
					return nil, ErrStopped
				}
			case reply:
				if m.ID == id {
					return line, nil
				}
			}
		}
	}
}

// Run calculates one stock. The error is about the process; the script's own
// diagnostic is in Result.Error.
func (h *Host) Run(ctx context.Context, job Job, read Reader) (Result, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	line, err := h.exchange(ctx, func(id int64) any {
		return struct {
			Kind string `json:"kind"`
			ID   int64  `json:"id"`
			Job
		}{"run", id, job}
	}, "result", read)
	if errors.Is(err, errLimit) {
		return Result{Error: "Pine 執行逾時，已停止該腳本"}, nil
	}
	if err != nil {
		return Result{}, err
	}
	var m message
	if err = json.Unmarshal(line, &m); err != nil {
		return Result{}, fmt.Errorf("Pine 選股執行環境回應格式異常：%w", err)
	}
	return m.Result, nil
}

// Prepared is a script's inputs as its settings list them, or the reason it
// does not compile.
type Prepared struct {
	MS     int               `json:"ms"`
	Error  string            `json:"error,omitempty"`
	Inputs []json.RawMessage `json:"inputs"`
}

// Prepare reads a script's inputs. The script is compiled, not calculated:
// the reads are for the libraries it imports.
func (h *Host) Prepare(ctx context.Context, source string, read Reader) (Prepared, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	line, err := h.exchange(ctx, func(id int64) any {
		return map[string]any{"kind": "prepare", "id": id, "source": source}
	}, "prepared", read)
	if errors.Is(err, errLimit) {
		return Prepared{Error: "讀取腳本參數逾時"}, nil
	}
	if err != nil {
		return Prepared{}, err
	}
	var prepared Prepared
	if err = json.Unmarshal(line, &prepared); err != nil {
		return Prepared{}, fmt.Errorf("Pine 選股執行環境回應格式異常：%w", err)
	}
	if prepared.Inputs == nil {
		prepared.Inputs = []json.RawMessage{}
	}
	return prepared, nil
}

// Candidate is a phrase a script can draw on candles: a line, or part of a
// line, of a label's text or of a plotshape() or plotchar() marker.
type Candidate struct {
	Text string `json:"text"`
	// label, shape or char.
	Kinds []string `json:"kinds"`
	// The source lines that spell the phrase.
	Lines []int `json:"lines"`
	// The chart shows a number or other computed text next to the phrase.
	Dynamic bool `json:"dynamic"`
}

// Analysis is what a script can draw on candles, read from its syntax tree
// without running it (web/src/pine-markers.ts).
type Analysis struct {
	MS    int    `json:"ms"`
	Error string `json:"error,omitempty"`
	Title string `json:"title,omitempty"`
	// Empty for a script that draws no text.
	Candidates []Candidate `json:"candidates"`
	// The calls that draw text on candles.
	Sinks int `json:"sinks"`
	// Some text comes from where no literal can be read, so the chart can
	// show texts Candidates lacks.
	Dynamic bool `json:"dynamic"`
}

// Analyze reads the texts a script can draw on candles. The script is parsed,
// not calculated: the reads are for the libraries it imports. A script that
// does not compile reports its diagnostic in Analysis.Error.
func (h *Host) Analyze(ctx context.Context, source string, read Reader) (Analysis, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	line, err := h.exchange(ctx, func(id int64) any {
		return map[string]any{"kind": "analyze", "id": id, "source": source}
	}, "analysis", read)
	if errors.Is(err, errLimit) {
		return Analysis{Error: "剖析腳本逾時"}, nil
	}
	if err != nil {
		return Analysis{}, err
	}
	var analysis Analysis
	if err = json.Unmarshal(line, &analysis); err != nil {
		return Analysis{}, fmt.Errorf("Pine 選股執行環境回應格式異常：%w", err)
	}
	if analysis.Candidates == nil {
		analysis.Candidates = []Candidate{}
	}
	return analysis, nil
}
