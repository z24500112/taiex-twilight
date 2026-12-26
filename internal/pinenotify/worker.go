package pinenotify

import (
	"context"
	"errors"
	"fmt"
	"log"
	"slices"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/mailer"
	"twstock/internal/pinescreen"
	"twstock/internal/realtime"
	"twstock/internal/research"
	"twstock/internal/store"
)

// Runner calculates one stock at a time: a pinescreen.Host.
type Runner interface {
	Run(ctx context.Context, job pinescreen.Job, read pinescreen.Reader) (pinescreen.Result, error)
	Analyze(ctx context.Context, source string, read pinescreen.Reader) (pinescreen.Analysis, error)
	Runtime() string
}

// Mailer sends a notification to its owner's verified address, which it
// returns. An error wrapping ErrUndeliverable is one no later try can mend.
type Mailer func(ctx context.Context, owner int64, title, body string, files []mailer.Attachment) (to string, err error)

// ErrUndeliverable marks a mail that cannot be sent as things stand: the
// owner has no verified address, or the site's mail service is switched off.
var ErrUndeliverable = errors.New("無法寄送")

// errEnded stops a run's calculation that was cancelled or has failed as a whole.
var errEnded = errors.New("run ended")

const mailTries = 3

// Worker runs the notifications, one stock to a runner at a time. The Batch
// runners are shared: a run takes one for each stock and gives it back when
// the stock is done, so runs going on at once take turns. A trial also has
// Quick, which reads scripts' texts as well: it never waits behind a scope
// of thousands, and with the Batch runners free it calculates as many stocks
// at once as a whole scope does (user, 2026-12-20: a trial is for measuring
// the speed and the results).
type Worker struct {
	S     *store.Store
	Batch []Runner
	Quick Runner
	// The sha256 of the Rust engine its runners have, if any.
	Rust string
	// Engines names the engines a stock is calculated in now, for the texts
	// scripts share; without it nothing is shared.
	Engines func(ctx context.Context) string
	// The stocks of screenings being calculated.
	texts sync.WaitGroup
	// The Batch runners free for a stock.
	pool     chan Runner
	poolOnce sync.Once
	// Read answers a runner's data reads as the notification's owner.
	Read func(ctx context.Context, owner int64) (pinescreen.Reader, error)
	Mail Mailer
	// One mail at a time: the loops that finish runs and the one that tries
	// again must not both send the same run.
	mailing sync.Mutex
}

// Run works until ctx ends. One worker serves a database.
func (w *Worker) Run(ctx context.Context) error {
	conn, err := w.S.DB.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()
	var locked bool
	if err = conn.QueryRow(ctx, `SELECT pg_try_advisory_lock(7712307, hashtext(current_schema()))`).Scan(&locked); err != nil {
		return err
	}
	if !locked {
		return fmt.Errorf("Pine 腳本通知 worker 已在執行")
	}
	defer conn.Exec(context.Background(), `SELECT pg_advisory_unlock(7712307, hashtext(current_schema()))`)
	// A run that was being calculated when the worker stopped goes on with
	// the stocks it has not done.
	if _, err = w.S.DB.Exec(ctx, `UPDATE pine_notify_runs SET state='queued',lease_until=NULL WHERE state='running'`); err != nil {
		return err
	}
	if _, err = w.S.DB.Exec(ctx, `UPDATE screening_texts SET state='queued' WHERE state='running'`); err != nil {
		return err
	}
	defer w.texts.Wait()
	var wg sync.WaitGroup
	loop := func(pause time.Duration, step func(context.Context) (bool, error)) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for ctx.Err() == nil {
				worked, err := step(ctx)
				if err != nil && ctx.Err() == nil {
					log.Printf("pine notify: %v", err)
				}
				if worked && err == nil {
					continue
				}
				select {
				case <-ctx.Done():
				case <-time.After(pause):
				}
			}
		}()
	}
	// A finished run is mailed at once; the slower loop below tries again
	// what the mail service did not take.
	mailed := func(step func(context.Context) (bool, error)) func(context.Context) (bool, error) {
		return func(ctx context.Context) (bool, error) {
			worked, err := step(ctx)
			for sent := worked && err == nil; sent; {
				if sent, err = w.MailStep(ctx); err != nil {
					return worked, err
				}
			}
			return worked, err
		}
	}
	loop(time.Second, mailed(w.QuickStep))
	loop(2*time.Second, mailed(w.BatchStep))
	loop(time.Second, w.ScreeningsStep)
	pruned := time.Time{}
	loop(20*time.Second, func(ctx context.Context) (bool, error) {
		if err := w.Beat(ctx); err != nil {
			return false, err
		}
		if _, err := Plan(ctx, w.S); err != nil {
			return false, err
		}
		if time.Since(pruned) > time.Hour {
			pruned = time.Now()
			if err := Prune(ctx, w.S); err != nil {
				return false, err
			}
		}
		return w.MailStep(ctx)
	})
	wg.Wait()
	return nil
}

// Beat records that the worker is up and whether it has the Pine engine, so
// the page can tell a member why a script is not read or a run does not start.
func (w *Worker) Beat(ctx context.Context) error {
	_, err := w.S.DB.Exec(ctx, `INSERT INTO settings(key,value) VALUES('pine-notify-worker',jsonb_build_object('engine',$1::boolean,'parallel',$2::int,'rust',$3::text))
		ON CONFLICT (key) DO UPDATE SET value=excluded.value,updated_at=now()`, w.Quick != nil && len(w.Batch) > 0, len(w.Batch), w.Rust)
	return err
}

// QuickStep reads the texts of one script that waits for it, or else
// calculates one trial. It reports whether there was anything to do.
func (w *Worker) QuickStep(ctx context.Context) (bool, error) {
	for _, read := range []func(context.Context) (bool, error){w.analyze, w.ScreeningScriptStep} {
		if worked, err := read(ctx); worked || err != nil {
			return worked, err
		}
	}
	if w.Quick == nil {
		return w.claim(ctx, true, nil)
	}
	return w.claim(ctx, true, []Runner{w.Quick})
}

// BatchStep calculates the next whole scope that waits, on the shared runners.
func (w *Worker) BatchStep(ctx context.Context) (bool, error) { return w.claim(ctx, false, nil) }

// shared hands out the Batch runners that are free.
func (w *Worker) shared() chan Runner {
	w.poolOnce.Do(func() {
		w.pool = make(chan Runner, len(w.Batch))
		for _, runner := range w.Batch {
			w.pool <- runner
		}
	})
	return w.pool
}

func (w *Worker) analyze(ctx context.Context) (bool, error) {
	var id, owner int64
	var source string
	err := w.S.DB.QueryRow(ctx, `SELECT id,user_id,source FROM pine_notify_rules WHERE analysis_state='pending' ORDER BY updated_at,id LIMIT 1`).Scan(&id, &owner, &source)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	found, state, err := w.drawable(ctx, owner, source)
	if err != nil {
		return false, err
	}
	// A script edited meanwhile keeps waiting, for its new text.
	_, err = w.S.DB.Exec(ctx, `UPDATE pine_notify_rules SET analysis=$2,analysis_state=$3 WHERE id=$1 AND source=$4 AND analysis_state='pending'`, id, found, state, source)
	return true, err
}

// drawable are the texts a script can draw, or why they cannot be read, and
// the state that makes.
func (w *Worker) drawable(ctx context.Context, owner int64, source string) (found pinescreen.Analysis, state string, err error) {
	if w.Quick == nil {
		found.Error = "這個版本沒有安裝 Pine 執行環境"
	} else if read, err := w.Read(ctx, owner); err != nil {
		found.Error = err.Error()
	} else if found, err = w.Quick.Analyze(ctx, source, read); err != nil {
		if ctx.Err() != nil {
			return found, "", ctx.Err()
		}
		log.Printf("pine notify analysis: %v", err)
		found = pinescreen.Analysis{Error: "剖析環境異常，請稍後再試"}
	}
	if found.Candidates == nil {
		found.Candidates = []pinescreen.Candidate{}
	}
	if found.Error != "" {
		return found, "failed", nil
	}
	return found, "done", nil
}

func (w *Worker) claim(ctx context.Context, trial bool, own []Runner) (bool, error) {
	var id int64
	err := w.S.DB.QueryRow(ctx, `UPDATE pine_notify_runs SET state='running',started_at=coalesce(started_at,now()),lease_until=now()+interval '15 minutes'
		WHERE id=(SELECT id FROM pine_notify_runs WHERE state='queued' AND (sample>0)=$1 ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING id`, trial).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	err = w.execute(ctx, id, own)
	if err == nil || ctx.Err() != nil {
		// A worker that is stopping leaves the run to go on when it starts again.
		return true, nil
	}
	_, failed := w.S.DB.Exec(context.WithoutCancel(ctx), `UPDATE pine_notify_runs SET state='failed',error=$2,completed_at=now(),lease_until=NULL,
		mail_state=CASE WHEN send_mail THEN 'pending' ELSE 'skipped' END,mail_next=now() WHERE id=$1 AND state='running'`, id, err.Error())
	return true, errors.Join(fmt.Errorf("run %d: %w", id, err), failed)
}

type outcome struct {
	Target
	status, failure string
	texts           []Text
	matched         []string
	notes           Notes
}

// execute calculates the stocks of a run that are not done and completes it,
// each stock on the first runner free: one of the run's own, or a shared one.
func (w *Worker) execute(ctx context.Context, id int64, own []Runner) error {
	run, err := LoadRun(ctx, w.S.DB, id)
	if err != nil {
		return err
	}
	runners := slices.Concat(own, w.Batch)
	if len(runners) == 0 {
		return fmt.Errorf("這個版本沒有安裝 Pine 執行環境")
	}
	if run.Symbols == nil {
		stocks, err := research.ScreenUniverse(ctx, w.S.DB, run.Universe.Definition(), run.Date, run.UserID, nil)
		if err != nil {
			return err
		}
		run.Symbols = make([]Target, 0, len(stocks))
		for _, stock := range stocks {
			run.Symbols = append(run.Symbols, Target{Symbol: stock.Symbol, Name: stock.Name, Market: stock.Market})
		}
		if run.Sample > 0 && len(run.Symbols) > run.Sample {
			run.Symbols = run.Symbols[:run.Sample]
		}
		if len(run.Symbols) == 0 {
			return fmt.Errorf("股票範圍在 %s 沒有任何股票", run.Date)
		}
		if _, err = w.S.DB.Exec(ctx, `UPDATE pine_notify_runs SET symbols=$2,total=$3 WHERE id=$1`, id, run.Symbols, len(run.Symbols)); err != nil {
			return err
		}
	}
	read, err := w.Read(ctx, run.UserID)
	if err != nil {
		return err
	}
	rows, err := w.S.DB.Query(ctx, `SELECT symbol FROM pine_notify_results WHERE run_id=$1`, id)
	if err != nil {
		return err
	}
	finished, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	done := make(map[string]bool, len(finished))
	for _, symbol := range finished {
		done[symbol] = true
	}

	calculation, cancel := context.WithCancel(ctx)
	defer cancel()
	var failure error
	var once sync.Once
	stop := func(err error) { once.Do(func() { failure = err; cancel() }) }
	mine := make(chan Runner, len(own))
	for _, runner := range own {
		mine <- runner
	}
	var borrowed chan Runner
	if len(w.Batch) > 0 {
		borrowed = w.shared()
	}
	var wg sync.WaitGroup
feed:
	for _, target := range run.Symbols {
		if done[target.Symbol] {
			continue
		}
		var runner Runner
		var back chan Runner
		for runner == nil {
			select {
			case runner = <-mine:
				back = mine
			case runner = <-borrowed:
				back = borrowed
				// A runner that is also one of the run's own (one host for
				// both) is never used for two stocks at once.
				if slices.Contains(own, runner) {
					borrowed <- runner
					borrowed, runner = nil, nil
				}
			case <-calculation.Done():
				break feed
			}
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { back <- runner }()
			if calculation.Err() != nil {
				return
			}
			result := w.calculate(calculation, runner, run, target, read)
			if calculation.Err() != nil {
				return
			}
			if err := w.record(calculation, run, result); err != nil {
				stop(err)
			}
		}()
	}
	wg.Wait()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if errors.Is(failure, errEnded) {
		return nil
	}
	if failure != nil {
		return failure
	}
	runtime := ""
	for _, runner := range runners {
		if runtime = runner.Runtime(); runtime != "" {
			break
		}
	}
	// A scope whose every stock failed is a failed run, with the stocks' own
	// errors kept: the script does not run on this data.
	_, err = w.S.DB.Exec(ctx, `UPDATE pine_notify_runs r SET
		state=CASE WHEN done>0 AND errors=done THEN 'failed' ELSE 'completed' END,
		error=CASE WHEN done>0 AND errors=done THEN coalesce((SELECT min(error) FROM pine_notify_results WHERE run_id=r.id),'') ELSE '' END,
		completed_at=now(),lease_until=NULL,runtime=$2,
		mail_state=CASE WHEN send_mail THEN 'pending' ELSE 'skipped' END,mail_next=now()
		WHERE id=$1 AND state='running'`, id, runtime)
	return err
}

// calculate runs the script on one stock and reads its last bar.
func calculate(ctx context.Context, runner Runner, run Run, target Target, read pinescreen.Reader) outcome {
	out := outcome{Target: target, status: "error", texts: []Text{}, matched: []string{}}
	if target.Market == "unknown" {
		out.failure = "查無此股票"
		return out
	}
	ctx = realtime.WithPages(ctx)
	job := pinescreen.Job{Source: run.Source, Symbol: target.Symbol, Timeframe: Timeframe, Date: run.Date, Bars: run.Bars, Labels: true, Limit: StockSeconds}
	result, err := runner.Run(ctx, job, read)
	if err != nil && ctx.Err() == nil {
		// The process stopped under this stock: it starts again for one more try.
		result, err = runner.Run(ctx, job, read)
	}
	out.notes.MS, out.notes.Engine = result.MS, result.Engine
	switch {
	case err != nil:
		out.failure = "Pine 執行環境異常：" + err.Error()
	case result.Error != "":
		out.failure = result.Error
	case barDate(result.Time) != run.Date:
		// A suspended stock's last bar is an earlier day's: its texts are not today's.
		out.status = "stale"
	default:
		out.status = "ok"
		for _, label := range result.Labels {
			out.texts = append(out.texts, Text{Text: label.Text, Tooltip: label.Tooltip})
		}
		out.matched = Match(out.texts, run.Markers, run.NotifyAll)
		out.notes.MissingMinutes = missingMinutes(result.Requests)
	}
	return out
}

// record keeps one stock's result and counts it. It returns errEnded when
// the run was cancelled meanwhile, or when it now fails as a whole.
func (w *Worker) record(ctx context.Context, run Run, out outcome) error {
	tx, err := w.S.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	tag, err := tx.Exec(ctx, `INSERT INTO pine_notify_results(run_id,symbol,name,market,status,labels,matched,notes,error)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`, run.ID, out.Symbol, out.Name, out.Market, out.status, out.texts, out.matched, out.notes, out.failure)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return tx.Commit(ctx)
	}
	hit, failed := 0, 0
	if len(out.matched) > 0 {
		hit = 1
	}
	if out.status == "error" {
		failed = 1
	}
	var done, errs int
	err = tx.QueryRow(ctx, `UPDATE pine_notify_runs SET done=done+1,hits=hits+$2,errors=errors+$3,lease_until=now()+interval '15 minutes'
		WHERE id=$1 AND state='running' RETURNING done,errors`, run.ID, hit, failed).Scan(&done, &errs)
	if errors.Is(err, pgx.ErrNoRows) {
		return errEnded
	}
	if err != nil {
		return err
	}
	// The same failure on every stock so far is the script's, not the stocks':
	// a script that does not compile need not be tried on thousands.
	if errs == done && done >= 5 {
		var kinds int
		if err = tx.QueryRow(ctx, `SELECT count(DISTINCT error) FROM pine_notify_results WHERE run_id=$1`, run.ID).Scan(&kinds); err != nil {
			return err
		}
		if kinds == 1 {
			if _, err = tx.Exec(ctx, `UPDATE pine_notify_runs SET state='failed',error=$2,completed_at=now(),lease_until=NULL,
				mail_state=CASE WHEN send_mail THEN 'pending' ELSE 'skipped' END,mail_next=now() WHERE id=$1`, run.ID, out.failure); err != nil {
				return err
			}
			if err = tx.Commit(ctx); err != nil {
				return err
			}
			return errEnded
		}
	}
	return tx.Commit(ctx)
}

// MailStep mails one finished run that waits for it.
func (w *Worker) MailStep(ctx context.Context) (bool, error) {
	w.mailing.Lock()
	defer w.mailing.Unlock()
	var id int64
	err := w.S.DB.QueryRow(ctx, `SELECT id FROM pine_notify_runs WHERE state IN ('completed','failed') AND mail_state='pending'
		AND coalesce(mail_next,now())<=now() ORDER BY id LIMIT 1`).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	run, err := LoadRun(ctx, w.S.DB, id)
	if err != nil {
		return false, err
	}
	rows, err := LoadRows(ctx, w.S.DB, run)
	if err != nil {
		return false, err
	}
	if run.State == "completed" && Summarize(rows).Listed == 0 && !run.SendEmpty {
		_, err = w.S.DB.Exec(ctx, `UPDATE pine_notify_runs SET mail_state='skipped' WHERE id=$1 AND mail_state='pending'`, id)
		return true, err
	}
	title, body := Letter(run, rows)
	var files []mailer.Attachment
	if run.State == "completed" {
		book, err := Workbook(run, rows)
		if err != nil {
			return false, err
		}
		files = []mailer.Attachment{{Name: FileName(run), Type: WorkbookType, Data: book}}
	}
	to := ""
	if w.Mail == nil {
		err = fmt.Errorf("%w：這個服務沒有設定寄信", ErrUndeliverable)
	} else {
		to, err = w.Mail(ctx, run.UserID, title, body, files)
	}
	switch {
	case err == nil:
		_, err = w.S.DB.Exec(ctx, `UPDATE pine_notify_runs SET mail_state='sent',mailed_to=$2,mailed_at=now(),mail_attempts=mail_attempts+1,mail_error='' WHERE id=$1`, id, to)
	case ctx.Err() != nil:
		return false, ctx.Err()
	case errors.Is(err, ErrUndeliverable):
		_, err = w.S.DB.Exec(ctx, `UPDATE pine_notify_runs SET mail_state='failed',mail_attempts=mail_attempts+1,mail_error=$2 WHERE id=$1`, id, err.Error())
	default:
		// The mail service's own words stay in the log; the member sees that it failed.
		log.Printf("pine notify mail %d: %v", id, err)
		state := "pending"
		if run.MailAttempts+1 >= mailTries {
			state = "failed"
		}
		_, err = w.S.DB.Exec(ctx, `UPDATE pine_notify_runs SET mail_state=$2,mail_attempts=mail_attempts+1,mail_next=now()+interval '5 minutes',
			mail_error='寄信服務沒有收下這封信' WHERE id=$1`, id, state)
	}
	return true, err
}
