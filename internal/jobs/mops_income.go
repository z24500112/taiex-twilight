package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"time"

	"twstock/internal/provider"
	"twstock/internal/store"
)

// MOPSIncomeDataset holds the comprehensive income lines of MOPS's IFRS
// financial statement pages, one record per line and duration on the quarter
// end. FinMind's statements have no selling, administrative or research and
// development expenses.
const MOPSIncomeDataset = "MOPSIncomeStatement"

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
// without a statement (not yet filed, or no consolidated report) stores
// nothing. Requests share the exchange's budget and wait at least pause apart.
func ImportMOPSIncome(ctx context.Context, s *store.Store, o *provider.Official, symbols []string, from, to string, pause time.Duration, progress func(string)) error {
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
			if !stored {
				page, err := o.MOPSStatementPage(ctx, symbol, year, season)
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
				lines, err := provider.ParseMOPSIncome(page, season)
				if err != nil {
					return fmt.Errorf("%s %dQ%d: %w", symbol, year, season, err)
				}
				if err := saveMOPSIncome(ctx, s, symbol, end, provider.MOPSStatementURL(symbol, year, season), lines); err != nil {
					return err
				}
				progress(fmt.Sprintf("%s %dQ%d: %d lines", symbol, year, season, len(lines)))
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
