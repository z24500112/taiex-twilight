package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/provider"
	"twstock/internal/store"
)

// MOPSFunctionDataset holds the note of employee benefits, depreciation and
// amortization by function from each company's quarterly and annual financial
// report PDF: one record per nature and duration on the quarter end, with the
// amounts charged to operating costs, operating expenses and in all.
// FactSet's cost of goods sold moves the depreciation and amortization charged
// to operating expenses into costs, and only this note splits them.
const MOPSFunctionDataset = "MOPSFunctionExpense"

// financialReportText downloads one report and converts it to text; tests
// replace it.
var financialReportText = func(ctx context.Context, o *provider.Official, symbol string, year, season int) (string, string, error) {
	pdf, name, err := o.FinancialReportPDF(ctx, symbol, year, season)
	if err != nil || pdf == nil {
		return "", name, err
	}
	text, err := provider.ReportText(ctx, pdf)
	return text, name, err
}

// ImportMOPSFunctionExpenses reads each symbol's financial report for every
// quarter from `from` to `to` and stores its note of expenses by function. A
// quarter already stored is skipped, so an interrupted import resumes; a
// quarter without a report or whose note cannot be read stores nothing.
func ImportMOPSFunctionExpenses(ctx context.Context, s *store.Store, o *provider.Official, symbols []string, from, to string, pause time.Duration, progress func(string)) error {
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
			end := quarterEnd(year, season)
			var stored bool
			if err := s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM dataset_records WHERE dataset=$1 AND symbol=$2 AND date=$3)`,
				MOPSFunctionDataset, symbol, end).Scan(&stored); err != nil {
				return err
			}
			if !stored {
				lines, name, err := readFunctionExpenses(ctx, o, symbol, year, season)
				var cooldown *store.SourceCooldownError
				if errors.As(err, &cooldown) {
					select {
					case <-ctx.Done():
						return ctx.Err()
					case <-time.After(cooldown.RetryAfter):
					}
					continue
				}
				if errors.Is(err, provider.ErrNoPDFText) {
					return err
				}
				if err != nil && failures < 3 && ctx.Err() == nil {
					failures++
					progress(fmt.Sprintf("%s %dQ%d: %v, retrying", symbol, year, season, err))
					select {
					case <-ctx.Done():
						return ctx.Err()
					case <-time.After(time.Duration(failures) * 30 * time.Second):
					}
					continue
				}
				failures = 0
				if err != nil {
					progress(fmt.Sprintf("%s %dQ%d: %v", symbol, year, season, err))
				} else if err := saveFunctionExpenses(ctx, s, symbol, end, name, year, lines); err != nil {
					return err
				} else {
					progress(fmt.Sprintf("%s %dQ%d: %d lines", symbol, year, season, len(lines)))
				}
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

func quarterEnd(year, season int) string {
	return time.Date(year, time.Month(season*3)+1, 1, 0, 0, 0, 0, time.UTC).AddDate(0, 0, -1).Format(time.DateOnly)
}

// readFunctionExpenses reads one quarter's note; no report gives no lines.
func readFunctionExpenses(ctx context.Context, o *provider.Official, symbol string, year, season int) ([]provider.FunctionExpense, string, error) {
	text, name, err := financialReportText(ctx, o, symbol, year, season)
	if err != nil || text == "" {
		return nil, name, err
	}
	lines, err := provider.ParseFunctionExpenses(text, season)
	return lines, name, err
}

func saveFunctionExpenses(ctx context.Context, s *store.Store, symbol, end, name string, year int, lines []provider.FunctionExpense) error {
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	revision := time.Now().UnixMicro()
	source := provider.FinancialReportSource(symbol, year) + "#" + name
	for _, line := range lines {
		payload, err := json.Marshal(map[string]any{"type": line.Nature, "months": line.Months, "cost": line.Cost,
			"expense": line.Expense, "value": line.Total, "unit": "TWD", "source": source})
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES($1,$2,$3,$4,$5,$6)
			ON CONFLICT (dataset,symbol,date,record_key) DO UPDATE SET payload=EXCLUDED.payload,revision=EXCLUDED.revision,fetched_at=now()
			WHERE dataset_records.payload IS DISTINCT FROM EXCLUDED.payload`,
			MOPSFunctionDataset, symbol, end, fmt.Sprintf("%s/%d", line.Nature, line.Months), payload, revision); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

// mopsFunctionStep runs a scheduled import of the notes by function. Like the
// MOPS income job it queues the quarters for which the site holds a listed
// stock's provider statements but no note; a quarter without a report, or
// whose note could not be read, waits a week before it is asked again. Each
// step then reads one report.
func (w *Worker) mopsFunctionStep(ctx context.Context, j job) error {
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
			    AND c.status IN ('no_data','failed') AND c.checked_at>now()-interval '7 days')
			  AND NOT EXISTS(SELECT 1 FROM job_items x JOIN jobs o ON o.id=x.job_id WHERE o.kind='mops-function' AND o.id<>$1
			    AND x.dataset=$4 AND x.symbol=f.symbol AND x.start_date=f.date AND x.state IN ('pending','running'))
			ON CONFLICT DO NOTHING`, j.ID, j.Params.Start, j.Params.End, MOPSFunctionDataset); err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `UPDATE jobs SET checkpoint='{"prepared":true}',total=(SELECT count(*) FROM job_items WHERE job_id=$1),
			state='queued',message='財報附註功能別費用：補抓已公告季報' WHERE id=$1 AND state='running'`, j.ID); err != nil {
			return err
		}
		return tx.Commit(ctx)
	}
	var id int64
	var symbol, date string
	var attempts int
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
	var stored bool
	if err = w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM dataset_records WHERE dataset=$1 AND symbol=$2 AND date=$3)`,
		MOPSFunctionDataset, symbol, date).Scan(&stored); err != nil {
		return err
	}
	if stored {
		return w.itemSourceResult(ctx, j, id, symbol, MOPSFunctionDataset, date, date, "fetched", 0, "已由其他匯入保存", "mops")
	}
	end, err := time.Parse(time.DateOnly, date)
	if err != nil {
		return err
	}
	year, season := end.Year(), int(end.Month())/3
	w.S.DB.Exec(ctx, "UPDATE jobs SET message=$2,updated_at=now() WHERE id=$1", j.ID, fmt.Sprintf("財報附註功能別費用 · %s %dQ%d", symbol, year, season))
	lines, name, err := readFunctionExpenses(ctx, provider.NewOfficialWithStore(w.S), symbol, year, season)
	var cooldown *store.SourceCooldownError
	if errors.As(err, &cooldown) {
		// The document server limits downloads: return the quarter and let
		// the job rest until the server's cooldown is over.
		if _, err = w.S.DB.Exec(ctx, "UPDATE job_items SET state='pending',attempts=GREATEST(attempts-1,0) WHERE id=$1", id); err != nil {
			return err
		}
		_, err = w.S.DB.Exec(ctx, `UPDATE jobs SET state='queued',lease_until=NULL,next_run=now()+$2*interval '1 second',
			message='證交所電子資料查詢作業下載過量，稍後繼續',updated_at=now() WHERE id=$1 AND state='running'`, j.ID, cooldown.RetryAfter.Seconds())
		return err
	}
	if err == nil && len(lines) > 0 {
		err = saveFunctionExpenses(ctx, w.S, symbol, date, name, year, lines)
	}
	if err != nil {
		if attempts >= 2 || errors.Is(err, provider.ErrNoPDFText) {
			return w.itemSourceResult(ctx, j, id, symbol, MOPSFunctionDataset, date, date, "failed", 0, err.Error(), "mops")
		}
		w.S.DB.Exec(ctx, "UPDATE job_items SET state='pending' WHERE id=$1", id)
		return err
	}
	if name == "" {
		return w.itemSourceResult(ctx, j, id, symbol, MOPSFunctionDataset, date, date, "no_data", 0, "證交所電子資料查詢作業尚無此季財報", "mops")
	}
	if len(lines) == 0 {
		return w.itemSourceResult(ctx, j, id, symbol, MOPSFunctionDataset, date, date, "no_data", 0, "財報中找不到可讀的功能別費用附註", "mops")
	}
	return w.itemSourceResult(ctx, j, id, symbol, MOPSFunctionDataset, date, date, "fetched", len(lines), "財報附註功能別費用已保存", "mops")
}
