package pinenotify

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"log"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/pinescreen"
	"twstock/internal/realtime"
)

// One script on one stock's day gives everybody the same texts, so it is
// calculated once: members' notifications and screenings (腳本文字) with the
// same script take what the first of them calculated (pine_text_results). It
// is taken only where a new calculation would start from the same: the same
// engines, and the same answer to every data read, each of which is asked
// again first. Reading takes a fraction of a heavy script's time.

// SourceHash names a script.
func SourceHash(source string) string {
	sum := sha256.Sum256([]byte(source))
	return hex.EncodeToString(sum[:])
}

// imports: a script with a library may read the member's own.
var imports = regexp.MustCompile(`(?m)^\s*import\s`)

// sharedKey is one script on one stock's day.
type sharedKey struct {
	script string
	owner  int64
	bars   int
	date   string
	symbol string
}

func keyOf(run Run, symbol string) sharedKey {
	key := sharedKey{script: SourceHash(run.Source), bars: run.Bars, date: run.Date, symbol: symbol}
	if imports.MatchString(run.Source) {
		key.owner = run.UserID
	}
	return key
}

// dataRead is one data read of a calculation: its path and the sha256 of the
// status and body it got.
type dataRead struct {
	Path string `json:"path"`
	Sum  string `json:"sum"`
}

// AnswerSum tells one answer to a read from another. A page of minute candles
// also says what time it is and how far the repair of missing minutes is:
// neither is of the candles, whose own changes count.
func AnswerSum(path string, status int, body []byte) string {
	h := sha256.New()
	h.Write([]byte{byte(status >> 8), byte(status)})
	if strings.HasPrefix(path, "/realtime/candles/") {
		// Go writes an object's keys in order: items, recovery, sample_note, server_time.
		from := bytes.LastIndex(body, []byte(`,"recovery":`))
		to := bytes.LastIndex(body, []byte(`,"sample_note":`))
		if from >= 0 && to > from {
			h.Write(body[:from])
			body = body[to:]
		}
		if from = bytes.LastIndex(body, []byte(`,"server_time":"`)); from >= 0 {
			if n := bytes.IndexByte(body[from+len(`,"server_time":"`):], '"'); n >= 0 {
				h.Write(body[:from])
				body = body[from+len(`,"server_time":"`)+n+1:]
			}
		}
	}
	h.Write(body)
	return hex.EncodeToString(h.Sum(nil))
}

// recorded passes reads on and keeps what each was answered. A path read
// twice with two answers makes the calculation one nobody else can use.
type recorded struct {
	mu      sync.Mutex
	reads   []dataRead
	sums    map[string]string
	changed bool
}

func (r *recorded) reader(read pinescreen.Reader) pinescreen.Reader {
	r.sums = map[string]string{}
	return func(ctx context.Context, path string) (int, []byte) {
		status, body := read(ctx, path)
		sum := AnswerSum(path, status, body)
		r.mu.Lock()
		defer r.mu.Unlock()
		if before, ok := r.sums[path]; ok {
			r.changed = r.changed || before != sum
			return status, body
		}
		r.sums[path] = sum
		r.reads = append(r.reads, dataRead{path, sum})
		return status, body
	}
}

// calculate is the package's calculate through what is shared: a stock's
// texts calculated before, where they still hold, or a calculation that is
// kept for the next who asks.
func (w *Worker) calculate(ctx context.Context, runner Runner, run Run, target Target, read pinescreen.Reader) outcome {
	ctx = realtime.WithPages(ctx)
	engine := ""
	if w.Engines != nil {
		engine = w.Engines(ctx)
	}
	if engine == "" || target.Market == "unknown" {
		return calculate(ctx, runner, run, target, read)
	}
	key := keyOf(run, target.Symbol)
	if out, ok := w.kept(ctx, key, engine, read); ok {
		out.Target = target
		if out.status == "ok" {
			out.matched = Match(out.texts, run.Markers, run.NotifyAll)
		}
		return out
	}
	seen := &recorded{}
	out := calculate(ctx, runner, run, target, seen.reader(read))
	if ctx.Err() == nil && (out.status == "ok" || out.status == "stale") && !seen.changed {
		if err := w.keep(ctx, key, engine, out, seen.reads); err != nil && ctx.Err() == nil {
			log.Printf("pine notify: keep the texts of %s: %v", key.symbol, err)
		}
	}
	return out
}

// kept is an earlier calculation that still holds.
func (w *Worker) kept(ctx context.Context, key sharedKey, engine string, read pinescreen.Reader) (outcome, bool) {
	out := outcome{matched: []string{}}
	var reads []dataRead
	var at time.Time
	err := w.S.DB.QueryRow(ctx, `SELECT status,texts,notes,reads,at FROM pine_text_results
		WHERE script=$1 AND owner=$2 AND bars=$3 AND date=$4 AND symbol=$5 AND engine=$6`, key.script, key.owner, key.bars, key.date, key.symbol, engine).
		Scan(&out.status, &out.texts, &out.notes, &reads, &at)
	if err != nil {
		if !errors.Is(err, pgx.ErrNoRows) && ctx.Err() == nil {
			log.Printf("pine notify: the texts kept of %s: %v", key.symbol, err)
		}
		return out, false
	}
	for _, r := range reads {
		if status, body := read(ctx, r.Path); ctx.Err() != nil || AnswerSum(r.Path, status, body) != r.Sum {
			return out, false
		}
	}
	out.notes.MS, out.notes.SharedAt = 0, &at
	return out, true
}

func (w *Worker) keep(ctx context.Context, key sharedKey, engine string, out outcome, reads []dataRead) error {
	_, err := w.S.DB.Exec(ctx, `INSERT INTO pine_text_results(script,owner,bars,date,symbol,engine,status,texts,notes,reads) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
		ON CONFLICT (script,date,symbol,bars,owner) DO UPDATE SET engine=excluded.engine,status=excluded.status,texts=excluded.texts,notes=excluded.notes,reads=excluded.reads,at=now()`,
		key.script, key.owner, key.bars, key.date, key.symbol, engine, out.status, out.texts, out.notes, reads)
	return err
}
