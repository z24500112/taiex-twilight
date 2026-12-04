package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"twstock/internal/provider"
	"twstock/internal/store"
)

// MOPSConferenceDataset keeps the investor conferences listed on MOPS, by
// company and date: when a company presents its results, which is when
// TradingView's earnings data take a quarter's results.
const MOPSConferenceDataset = "MOPSInvestorConference"

// mopsConferenceMarkets are MOPS's listed and OTC markets.
var mopsConferenceMarkets = []string{"sii", "otc"}

// mopsConferencePage reads one month's listing of a market; tests replace it.
var mopsConferencePage = func(ctx context.Context, o *provider.Official, market string, year int, month time.Month) ([]byte, error) {
	return o.MOPSConferencePage(ctx, market, year, month)
}

// ImportMOPSConferences keeps every listed and OTC company's investor
// conferences of the months from..to (YYYY-MM), one request per market and month.
func ImportMOPSConferences(ctx context.Context, s *store.Store, o *provider.Official, from, to string, pause time.Duration, progress func(string)) error {
	start, err := time.Parse("2006-01", from)
	if err != nil {
		return fmt.Errorf("起始月份格式應為 YYYY-MM")
	}
	end, err := time.Parse("2006-01", to)
	if err != nil {
		return fmt.Errorf("結束月份格式應為 YYYY-MM")
	}
	failures := 0
	for month := start; !month.After(end); month = month.AddDate(0, 1, 0) {
		for i := 0; i < len(mopsConferenceMarkets); {
			market := mopsConferenceMarkets[i]
			page, err := mopsConferencePage(ctx, o, market, month.Year(), month.Month())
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
				failures++
				progress(fmt.Sprintf("%s %s: %v, retrying", market, month.Format("2006-01"), err))
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(time.Duration(failures) * 30 * time.Second):
				}
				continue
			}
			if err != nil {
				return fmt.Errorf("%s %s: %w", market, month.Format("2006-01"), err)
			}
			failures = 0
			conferences := provider.ParseMOPSConferences(page)
			if err := saveMOPSConferences(ctx, s, market, conferences); err != nil {
				return err
			}
			progress(fmt.Sprintf("%s %s: %d conferences", market, month.Format("2006-01"), len(conferences)))
			i++
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(pause):
			}
		}
	}
	return nil
}

func saveMOPSConferences(ctx context.Context, s *store.Store, market string, conferences []provider.MOPSConference) error {
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	revision := time.Now().UnixMicro()
	seen := map[string]int{}
	for _, c := range conferences {
		// A company may hold more than one conference at the same time of a day.
		key := c.Symbol + "|" + c.Date + "|" + c.Time
		seen[key]++
		recordKey := c.Time
		if seen[key] > 1 {
			recordKey = fmt.Sprintf("%s/%d", c.Time, seen[key])
		}
		payload, err := json.Marshal(map[string]any{"time": c.Time, "name": c.Name, "place": c.Place, "summary": c.Summary,
			"market": market, "source": provider.MOPSConferenceURL})
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES($1,$2,$3,$4,$5,$6)
			ON CONFLICT (dataset,symbol,date,record_key) DO UPDATE SET payload=EXCLUDED.payload,revision=EXCLUDED.revision,fetched_at=now()
			WHERE dataset_records.payload IS DISTINCT FROM EXCLUDED.payload`,
			MOPSConferenceDataset, c.Symbol, c.Date, recordKey, payload, revision); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}
