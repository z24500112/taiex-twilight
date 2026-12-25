package pinenotify

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/pinescreen"
	"twstock/internal/store"
)

// Comparison calculates a finished run's stocks again in the Rust engine and
// holds them against what the run kept, which the JavaScript engine
// calculated, as of the time the run started: a script can look at the
// clock. Where the two differ, or with Both, the JavaScript engine
// calculates the stock again too, on the same data, and every number the
// host reports is compared: the plots' last two values, the alerts, the
// texts and which requests came back empty. It writes nothing to the database.
type Comparison struct {
	S         *store.Store
	Read      pinescreen.Reader
	Node, Dir string
	Parallel  int
	// Only these stocks of the run; none means all.
	Symbols []string
	Both    bool
	// The rule's script as it is now on the run's stocks, instead of the one
	// the run had: the engines are held against each other alone.
	Current bool
	// A script of one's own on the run's stocks, in place of the run's: the
	// engines are held against each other alone.
	Source string
	// Another run whose stocks to use, a whole market for a script that ran on
	// a few: the engines are held against each other alone.
	StocksOf int64
	// Another Rust engine (its path) to hold this one against, in place of the
	// JavaScript engine: one that has already been compared with it.
	Against string
	// Now, in milliseconds, in place of the time the run was calculated.
	Now int64
	Out io.Writer
}

type compared struct {
	symbol, verdict, detail string
	rust, js                int
}

// Verdicts of a stock, the first two of them good.
const (
	sameKept    = "same as kept"
	sameNow     = "same as the other engine now"
	different   = "DIFFERENT"
	unsupported = "not run by Rust"
)

// Run reports each stock that is not the same and then the counts; ok tells
// whether every stock was.
func (c Comparison) Run(ctx context.Context, runID int64) (ok bool, err error) {
	run, err := LoadRun(ctx, c.S.DB, runID)
	if err != nil {
		return false, err
	}
	if c.Source != "" {
		c.Current, c.Both, run.Source = true, true, c.Source
	} else if c.Current {
		c.Both = true
		if err = c.S.DB.QueryRow(ctx, `SELECT source FROM pine_notify_rules WHERE id=$1`, run.RuleID).Scan(&run.Source); err != nil {
			return false, err
		}
	}
	engine, hash := FindRust(c.Dir)
	if hash == "" {
		return false, fmt.Errorf("no Rust engine in %s", c.Dir)
	}
	type kept struct {
		status, failure string
		texts           []Text
	}
	stored := map[string]kept{}
	rows, err := c.S.DB.Query(ctx, `SELECT symbol,status,error,labels FROM pine_notify_results WHERE run_id=$1`, runID)
	if err != nil {
		return false, err
	}
	var symbol string
	var k kept
	if _, err = pgx.ForEachRow(rows, []any{&symbol, &k.status, &k.failure, &k.texts}, func() error {
		stored[symbol] = k
		k.texts = nil
		return nil
	}); err != nil {
		return false, err
	}
	// Within the evening: a run may start in the minute its prices arrive.
	now := c.Now
	if now == 0 && run.StartedAt != nil {
		now = run.StartedAt.Add(time.Hour).UnixMilli()
	}
	other := "the JavaScript engine"
	if c.Against != "" {
		c.Both, other = true, c.Against
		if filepath.Dir(c.Against) != filepath.Clean(c.Dir) {
			return false, fmt.Errorf("%s is not in %s, where the engines may be read", c.Against, c.Dir)
		}
	}
	stocks := run.Symbols
	if c.StocksOf != 0 {
		from, err := LoadRun(ctx, c.S.DB, c.StocksOf)
		if err != nil {
			return false, err
		}
		c.Both, stocks = true, from.Symbols
	}
	targets := []Target{}
	for _, t := range stocks {
		if _, done := stored[t.Symbol]; (done || c.StocksOf != 0) && (len(c.Symbols) == 0 || slices.Contains(c.Symbols, t.Symbol)) {
			targets = append(targets, t)
		}
	}
	fmt.Fprintf(c.Out, "run %d of %s, %d stocks, Rust engine %.12s against %s, %d at once\n", runID, run.Date, len(targets), hash, other, c.Parallel)

	work := make(chan Target)
	done := make(chan compared)
	var wg sync.WaitGroup
	for range max(c.Parallel, 1) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			script := NewHost(ctx, c.S, c.Node, c.Dir)
			js := script.Host
			if c.Against != "" {
				js = &pinescreen.Host{Node: c.Node, Script: js.Script, Engine: c.Against, Args: RustArgs(ctx, c.Node, c.Dir), Limit: HostLimit}
			}
			rust := &pinescreen.Host{Node: c.Node, Script: js.Script, Engine: engine, Args: RustArgs(ctx, c.Node, c.Dir), Limit: HostLimit}
			defer js.Close()
			defer rust.Close()
			for t := range work {
				out := compared{symbol: t.Symbol}
				mine := &recorder{Host: rust, now: now}
				got := calculate(ctx, mine, run, t, c.Read)
				out.rust = mine.result.MS
				was, ran := stored[t.Symbol]
				same := ran && !c.Current && got.status == was.status && got.failure == was.failure && slices.Equal(got.texts, was.texts)
				if same {
					out.verdict = sameKept
				}
				if c.Both || !same {
					theirs := &recorder{Host: js, now: now}
					calculate(ctx, theirs, run, t, c.Read)
					out.js = theirs.result.MS
					if what := unlike(mine.result, theirs.result); what == "" {
						if !same {
							out.verdict = sameNow
						}
						// Of a script of one's own, what was the same.
						if c.Source != "" {
							out.detail = gave(mine.result)
						}
					} else {
						out.verdict, out.detail = different, what+onlyOne(mine.result, theirs.result)
						if c.Source != "" {
							out.detail += "\n  this:  " + gave(mine.result) + "\n  other: " + gave(theirs.result)
						}
						if strings.HasPrefix(mine.result.Error, "not supported yet") {
							out.verdict, out.detail = unsupported, mine.result.Error
						}
					}
				}
				done <- out
			}
		}()
	}
	go func() {
		defer close(work)
		for _, t := range targets {
			select {
			case work <- t:
			case <-ctx.Done():
				return
			}
		}
	}()
	go func() { wg.Wait(); close(done) }()
	counts, total, slowest, both, rustBoth, jsBoth := map[string]int{}, 0, compared{}, 0, 0, 0
	started := time.Now()
	n := 0
	for r := range done {
		n++
		counts[r.verdict]++
		total += r.rust
		if r.rust > slowest.rust {
			slowest = r
		}
		if r.js > 0 {
			both, rustBoth, jsBoth = both+1, rustBoth+r.rust, jsBoth+r.js
		}
		if r.verdict != sameKept {
			fmt.Fprintf(c.Out, "%s %s %s\n", r.symbol, r.verdict, r.detail)
		}
		if n%100 == 0 {
			fmt.Fprintf(c.Out, "%d/%d in %s: %v\n", n, len(targets), time.Since(started).Round(time.Second), counts)
		}
	}
	if n == 0 {
		return false, ctx.Err()
	}
	fmt.Fprintf(c.Out, "%d of %d stocks in %s: %v\nRust %d ms a stock, slowest %s %d ms\n", n, len(targets), time.Since(started).Round(time.Second), counts, total/n, slowest.symbol, slowest.rust)
	if both > 0 {
		fmt.Fprintf(c.Out, "on the %d stocks of both engines: Rust %d ms, the other %d ms a stock\n", both, rustBoth/both, jsBoth/both)
	}
	return n == len(targets) && counts[sameKept]+counts[sameNow] == n, ctx.Err()
}

// onlyOne tells of a difference that is one engine giving up, as the JavaScript
// engine does on a busy machine when a stock takes it longer than StockSeconds.
// What it said may quote the script, so only the time is given.
func onlyOne(mine, theirs pinescreen.Result) string {
	who, ms := "this", mine.MS
	switch {
	case (mine.Error != "") == (theirs.Error != ""):
		return ""
	case theirs.Error != "":
		who, ms = "the other", theirs.MS
	}
	return fmt.Sprintf(" (only %s engine failed, after %d s of at most %d)", who, ms/1000, StockSeconds)
}

// gave is what a script of one's own said: its error, or its last label.
func gave(r pinescreen.Result) string {
	if r.Error != "" {
		return "error: " + r.Error
	}
	if len(r.Labels) == 0 {
		return "no labels"
	}
	return fmt.Sprintf("%d labels: %s", len(r.Labels), strings.ReplaceAll(r.Labels[len(r.Labels)-1].Text, "\n", " / "))
}

// recorder keeps the whole result calculate() reads its texts from.
type recorder struct {
	*pinescreen.Host
	now    int64
	result pinescreen.Result
}

func (r *recorder) Run(ctx context.Context, job pinescreen.Job, read pinescreen.Reader) (pinescreen.Result, error) {
	job.Now = r.now
	started := time.Now()
	result, err := r.Host.Run(ctx, job, read)
	r.result = result
	if err != nil {
		r.result.Error, r.result.MS = err.Error(), int(time.Since(started).Milliseconds())
	}
	return result, err
}

// answered is what a notification uses of the requests: which timeframes came
// back empty. The bars themselves add up over the reads, and the JavaScript
// engine reads one source twice where the Rust engine keeps it.
func answered(requests []pinescreen.Request) map[string]bool {
	found := map[string]bool{}
	for _, r := range requests {
		found[r.Symbol+" "+r.Timeframe] = r.Rows > 0
	}
	return found
}

// unlike names the parts in which two results are not the same.
func unlike(a, b pinescreen.Result) string {
	parts := []struct {
		name string
		a, b any
	}{
		{"error", a.Error, b.Error}, {"bars", []any{a.Ticker, a.Time, a.Bars, a.Bar, a.PreviousBar}, []any{b.Ticker, b.Time, b.Bars, b.Bar, b.PreviousBar}},
		{"format", a.Format, b.Format}, {"plots", a.Plots, b.Plots}, {"alerts", a.Alerts, b.Alerts}, {"labels", a.Labels, b.Labels}, {"requests", answered(a.Requests), answered(b.Requests)},
	}
	names := []string{}
	for _, p := range parts {
		x, _ := json.Marshal(p.a)
		y, _ := json.Marshal(p.b)
		if string(x) != string(y) {
			names = append(names, p.name)
		}
	}
	return strings.Join(names, ", ")
}
