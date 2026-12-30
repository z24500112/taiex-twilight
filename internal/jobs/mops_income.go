package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/provider"
	"twstock/internal/store"
)

// MOPSIncomeDataset holds the comprehensive income lines of MOPS's IFRS
// financial statement pages, one record per line and duration on the quarter
// end. FinMind's statements have no selling, administrative or research and
// development expenses.
const MOPSIncomeDataset = "MOPSIncomeStatement"

// MOPSPreferredDataset holds the preference share capital on the balance sheet
// of the same pages, one record on the quarter end of a company that has any.
// FinMind's balance sheets have no such line, and the equity of the ordinary
// shares is the parent's equity without it.
const MOPSPreferredDataset = "MOPSPreferredCapital"

// MOPSQuarter reads "2024Q3" as a fiscal year and quarter.
func MOPSQuarter(text string) (year, season int, err error) {
	if len(text) != 6 || text[4] != 'Q' {
		return 0, 0, fmt.Errorf("季別應為 YYYYQn：%s", text)
	}
	year, err = strconv.Atoi(text[:4])
	if err == nil {
		season, err = strconv.Atoi(text[5:])
	}
	if err != nil || season < 1 || season > 4 {
		return 0, 0, fmt.Errorf("季別應為 YYYYQn：%s", text)
	}
	return year, season, nil
}

// ImportMOPSIncome reads each symbol's t164sb01 page for every quarter from
// `from` to `to` and stores its comprehensive income lines. A quarter already
// stored for a symbol is skipped, so an interrupted import resumes; a page
// without a statement (not yet filed) stores nothing. Requests share the
// exchange's budget and wait at least pause apart. With individual it asks only
// for the statements of companies without subsidiaries, for the quarters whose
// provider statements the site has: those that an import before 2026-12-31
// found no consolidated statements for.
func ImportMOPSIncome(ctx context.Context, s *store.Store, o *provider.Official, symbols []string, from, to string, individual bool, pause time.Duration, progress func(string)) error {
	startYear, startSeason, err := MOPSQuarter(from)
	if err != nil {
		return err
	}
	endYear, endSeason, err := MOPSQuarter(to)
	if err != nil {
		return err
	}
	failures := 0
	for _, symbol := range symbols {
		for year, season := startYear, startSeason; year*4+season <= endYear*4+endSeason; {
			end := time.Date(year, time.Month(season*3)+1, 1, 0, 0, 0, 0, time.UTC).AddDate(0, 0, -1).Format(time.DateOnly)
			var stored bool
			if err := s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM dataset_records WHERE dataset=$1 AND symbol=$2 AND date=$3)`,
				MOPSIncomeDataset, symbol, end).Scan(&stored); err != nil {
				return err
			}
			if !stored && individual {
				if err := s.DB.QueryRow(ctx, `SELECT NOT EXISTS(SELECT 1 FROM dataset_records WHERE dataset='TaiwanStockFinancialStatements' AND symbol=$1 AND date=$2)`,
					symbol, end).Scan(&stored); err != nil {
					return err
				}
			}
			if !stored {
				statement, err := readMOPSStatement(ctx, s, o, symbol, end, year, season, individual)
				var cooldown *store.SourceCooldownError
				if errors.As(err, &cooldown) {
					select {
					case <-ctx.Done():
						return ctx.Err()
					case <-time.After(cooldown.RetryAfter):
					}
					continue
				}
				if err != nil && failures < 3 && ctx.Err() == nil {
					// MOPS answers 502 now and then; wait and ask again.
					failures++
					progress(fmt.Sprintf("%s %dQ%d: %v, retrying", symbol, year, season, err))
					select {
					case <-ctx.Done():
						return ctx.Err()
					case <-time.After(time.Duration(failures) * 30 * time.Second):
					}
					continue
				}
				if err != nil {
					return fmt.Errorf("%s %dQ%d: %w", symbol, year, season, err)
				}
				failures = 0
				if err := saveMOPSIncome(ctx, s, symbol, end, statement.source, statement.lines); err != nil {
					return err
				}
				if err := saveMOPSPreferred(ctx, s, symbol, end, statement.source, statement.page); err != nil {
					return fmt.Errorf("%s %dQ%d: %w", symbol, year, season, err)
				}
				progress(fmt.Sprintf("%s %dQ%d: %d lines", symbol, year, season, len(statement.lines)))
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(pause):
				}
			}
			if season++; season > 4 {
				year, season = year+1, 1
			}
		}
	}
	return nil
}

func saveMOPSIncome(ctx context.Context, s *store.Store, symbol, end, source string, lines []provider.MOPSLine) error {
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	revision := time.Now().UnixMicro()
	for _, line := range lines {
		for months, amount := range line.Amounts {
			payload, err := json.Marshal(map[string]any{"type": line.Code, "label": line.Label, "months": months,
				"value": amount * 1000, "unit": "TWD", "source": source})
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES($1,$2,$3,$4,$5,$6)
				ON CONFLICT (dataset,symbol,date,record_key) DO UPDATE SET payload=EXCLUDED.payload,revision=EXCLUDED.revision,fetched_at=now()
				WHERE dataset_records.payload IS DISTINCT FROM EXCLUDED.payload`,
				MOPSIncomeDataset, symbol, end, fmt.Sprintf("%s/%d", line.Code, months), payload, revision); err != nil {
				return err
			}
		}
	}
	return tx.Commit(ctx)
}

// saveMOPSPreferred stores the preference share capital that a page states.
func saveMOPSPreferred(ctx context.Context, s *store.Store, symbol, end, source string, page []byte) error {
	preferred, err := provider.ParseMOPSPreferred(page)
	if err != nil || preferred == nil {
		return err
	}
	payload, err := json.Marshal(map[string]any{"type": preferred.Code, "value": preferred.Amount * 1000, "unit": "TWD", "source": source})
	if err != nil {
		return err
	}
	_, err = s.DB.Exec(ctx, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES($1,$2,$3,'preferred',$4,$5)
		ON CONFLICT (dataset,symbol,date,record_key) DO UPDATE SET payload=EXCLUDED.payload,revision=EXCLUDED.revision,fetched_at=now()
		WHERE dataset_records.payload IS DISTINCT FROM EXCLUDED.payload`, MOPSPreferredDataset, symbol, end, payload, time.Now().UnixMicro())
	return err
}

// ImportMOPSPreferred reads the pages of companies with preference shares for
// every quarter from `from` to `to`, for the quarters whose income statements
// were stored before the site kept their preference share capital. A quarter
// stored already is skipped, and one without a page or the line stores nothing.
func ImportMOPSPreferred(ctx context.Context, s *store.Store, o *provider.Official, symbols []string, from, to string, pause time.Duration, progress func(string)) error {
	startYear, startSeason, err := MOPSQuarter(from)
	if err != nil {
		return err
	}
	endYear, endSeason, err := MOPSQuarter(to)
	if err != nil {
		return err
	}
	for _, symbol := range symbols {
		for quarter := startYear*4 + startSeason - 1; quarter < endYear*4+endSeason; quarter++ {
			year, season := quarter/4, quarter%4+1
			end := quarterEnd(year, season)
			var stored bool
			if err := s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM dataset_records WHERE dataset=$1 AND symbol=$2 AND date=$3)`,
				MOPSPreferredDataset, symbol, end).Scan(&stored); err != nil {
				return err
			}
			for attempt := 0; !stored; attempt++ {
				wait := pause
				page, err := mopsStatementPage(ctx, o, symbol, year, season)
				if err == nil {
					err = saveMOPSPreferred(ctx, s, symbol, end, provider.MOPSStatementURL(symbol, year, season), page)
				}
				var cooldown *store.SourceCooldownError
				switch {
				case err == nil:
					stored = true
					progress(fmt.Sprintf("%s %dQ%d", symbol, year, season))
				case errors.As(err, &cooldown):
					wait = cooldown.RetryAfter
				case attempt < 3:
					// MOPS answers 502 now and then; wait and ask again.
					wait = time.Duration(attempt+1) * 30 * time.Second
					progress(fmt.Sprintf("%s %dQ%d: %v, retrying", symbol, year, season, err))
				default:
					return fmt.Errorf("%s %dQ%d: %w", symbol, year, season, err)
				}
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(wait):
				}
			}
		}
	}
	return nil
}

// mopsStatementPage reads one t164sb01 page, and mopsIndividualPage that of a
// company without subsidiaries, mopsPagePause after it; tests replace them.
var (
	mopsStatementPage = func(ctx context.Context, o *provider.Official, symbol string, year, season int) ([]byte, error) {
		return o.MOPSStatementPage(ctx, symbol, year, season)
	}
	mopsIndividualPage = func(ctx context.Context, o *provider.Official, symbol string, year, season int) ([]byte, error) {
		return o.MOPSIndividualPage(ctx, symbol, year, season)
	}
	mopsPagePause = 2 * time.Second
)

// mopsStatement is one read page with its comprehensive income lines.
type mopsStatement struct {
	page   []byte
	lines  []provider.MOPSLine
	source string
}

// readMOPSStatement reads a quarter's consolidated statements, and the
// company's own where it has none to consolidate. MOPS answers a company that
// consolidates with no individual page; the total assets are compared with the
// provider's all the same, so that no parent's statement stands for its group's.
func readMOPSStatement(ctx context.Context, s *store.Store, o *provider.Official, symbol, end string, year, season int, individual bool) (mopsStatement, error) {
	if !individual {
		page, err := mopsStatementPage(ctx, o, symbol, year, season)
		if err != nil {
			return mopsStatement{}, err
		}
		lines, err := provider.ParseMOPSIncome(page, season)
		if err != nil || len(lines) > 0 {
			return mopsStatement{page, lines, provider.MOPSStatementURL(symbol, year, season)}, err
		}
		select {
		case <-ctx.Done():
			return mopsStatement{}, ctx.Err()
		case <-time.After(mopsPagePause):
		}
	}
	page, err := mopsIndividualPage(ctx, o, symbol, year, season)
	if err != nil {
		return mopsStatement{}, err
	}
	lines, err := provider.ParseMOPSIncome(page, season)
	if err != nil || len(lines) == 0 {
		return mopsStatement{}, err
	}
	stated, err := provider.ParseMOPSTotalAssets(page)
	if err != nil || stated == nil {
		return mopsStatement{}, err
	}
	var provided *float64
	if err := s.DB.QueryRow(ctx, `SELECT max((payload->>'value')::float8) FROM dataset_records WHERE dataset='TaiwanStockBalanceSheet' AND symbol=$1 AND date=$2
		AND payload->>'type'='TotalAssets' AND jsonb_typeof(payload->'value')='number'`, symbol, end).Scan(&provided); err != nil {
		return mopsStatement{}, err
	}
	if provided == nil || math.Abs(*stated*1000-*provided) > *provided*.001 {
		return mopsStatement{}, nil
	}
	return mopsStatement{page, lines, provider.MOPSIndividualURL(symbol, year, season)}, nil
}

// MOPSIncomeStart is the first quarter the scheduled import keeps: the
// verification period from 2021 needs the trailing quarters of 2020.
const MOPSIncomeStart = "2020-03-31"

// mopsReleaseStart is where a nightly update of the MOPS statements and notes
// starts: six months before its date, the quarter just filed and the one
// before it, late filers included. The nightly jobs run in the post-close
// window ahead of other downloads, so the quarters before are left to the
// backfill imports (twstock mops-income / mops-function) instead of queuing
// the whole history every night.
func mopsReleaseStart(date string) string {
	t, err := time.Parse(time.DateOnly, date)
	if err != nil {
		return MOPSIncomeStart
	}
	start := t.AddDate(0, -6, 0).Format(time.DateOnly)
	if start < MOPSIncomeStart {
		return MOPSIncomeStart
	}
	return start
}

// mopsIncomeStep runs a scheduled MOPS income job. It queues the quarters for
// which the site already holds the provider's statements of a listed stock
// but no MOPS income statement, so it reads only filed reports; a quarter whose
// page had no statement waits a week before it is asked again. Each step then
// reads one page.
func (w *Worker) mopsIncomeStep(ctx context.Context, j job) error {
	if !j.Prepared {
		tx, err := w.S.DB.Begin(ctx)
		if err != nil {
			return err
		}
		defer tx.Rollback(ctx)
		if _, err = tx.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date)
			SELECT DISTINCT $1::bigint,f.symbol,$4::text,f.date,f.date FROM dataset_records f
			JOIN instruments i ON i.symbol=f.symbol AND i.kind='stock' AND i.delisted_on IS NULL
			WHERE f.dataset='TaiwanStockFinancialStatements' AND f.date BETWEEN $2::date AND $3::date
			  AND extract(month FROM f.date) IN (3,6,9,12) AND f.date=(date_trunc('month',f.date)+interval '1 month - 1 day')::date
			  AND NOT EXISTS(SELECT 1 FROM dataset_records m WHERE m.dataset=$4 AND m.symbol=f.symbol AND m.date=f.date)
			  AND NOT EXISTS(SELECT 1 FROM coverage c WHERE c.symbol=f.symbol AND c.dataset=$4 AND c.start_date=f.date
			    AND c.status='no_data' AND c.checked_at>now()-interval '7 days')
			  AND NOT EXISTS(SELECT 1 FROM job_items x JOIN jobs o ON o.id=x.job_id WHERE o.kind='mops-income' AND o.id<>$1
			    AND x.dataset=$4 AND x.symbol=f.symbol AND x.start_date=f.date AND x.state IN ('pending','running'))
			ON CONFLICT DO NOTHING`, j.ID, j.Params.Start, j.Params.End, MOPSIncomeDataset); err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `UPDATE jobs SET checkpoint='{"prepared":true}',total=(SELECT count(*) FROM job_items WHERE job_id=$1),
			state='queued',message='公開資訊觀測站綜合損益表：補抓已公告季報' WHERE id=$1 AND state='running'`, j.ID); err != nil {
			return err
		}
		return tx.Commit(ctx)
	}
	var id int64
	var symbol, date string
	var attempts int
	// One step reads one quarter, so an item still running here was cut off
	// by a restart: take it up again (see sequentialItemStates).
	err := w.S.DB.QueryRow(ctx, `SELECT id,symbol,start_date::text,attempts FROM job_items WHERE job_id=$1 AND state IN `+sequentialItemStates+`
		ORDER BY start_date DESC,symbol LIMIT 1`, j.ID).Scan(&id, &symbol, &date, &attempts)
	if err == pgx.ErrNoRows {
		return w.finish(ctx, j)
	}
	if err != nil {
		return err
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(2 * time.Second):
	}
	var active bool
	if err = w.S.DB.QueryRow(ctx, "SELECT state='running' FROM jobs WHERE id=$1", j.ID).Scan(&active); err != nil || !active {
		return err
	}
	if _, err = w.S.DB.Exec(ctx, "UPDATE job_items SET state='running',attempts=attempts+1 WHERE id=$1", id); err != nil {
		return err
	}
	// Another import (twstock mops-income) may have stored it meanwhile.
	var stored bool
	if err = w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM dataset_records WHERE dataset=$1 AND symbol=$2 AND date=$3)`,
		MOPSIncomeDataset, symbol, date).Scan(&stored); err != nil {
		return err
	}
	if stored {
		return w.itemSourceResult(ctx, j, id, symbol, MOPSIncomeDataset, date, date, "fetched", 0, "已由其他匯入保存", "mops")
	}
	end, err := time.Parse(time.DateOnly, date)
	if err != nil {
		return err
	}
	year, season := end.Year(), int(end.Month())/3
	w.S.DB.Exec(ctx, "UPDATE jobs SET message=$2,updated_at=now() WHERE id=$1", j.ID, fmt.Sprintf("公開資訊觀測站綜合損益表 · %s %dQ%d", symbol, year, season))
	statement, err := readMOPSStatement(ctx, w.S, provider.NewOfficialWithStore(w.S), symbol, date, year, season, false)
	if err == nil {
		err = saveMOPSIncome(ctx, w.S, symbol, date, statement.source, statement.lines)
	}
	if err == nil {
		err = saveMOPSPreferred(ctx, w.S, symbol, date, statement.source, statement.page)
	}
	if err != nil {
		if attempts >= 2 {
			return w.itemSourceResult(ctx, j, id, symbol, MOPSIncomeDataset, date, date, "failed", 0, err.Error(), "mops")
		}
		w.S.DB.Exec(ctx, "UPDATE job_items SET state='pending' WHERE id=$1", id)
		return err
	}
	if len(statement.lines) == 0 {
		return w.itemSourceResult(ctx, j, id, symbol, MOPSIncomeDataset, date, date, "no_data", 0, "觀測站此季尚無綜合損益表", "mops")
	}
	return w.itemSourceResult(ctx, j, id, symbol, MOPSIncomeDataset, date, date, "fetched", len(statement.lines), "觀測站綜合損益表已保存", "mops")
}
