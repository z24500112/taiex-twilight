package jobs

import (
	"context"
	"log"
	"time"
	"twstock/internal/shareaction"
	"twstock/internal/store"
	"twstock/internal/valuation"

	"github.com/jackc/pgx/v5"
	"twstock/internal/disposition"
	"twstock/internal/foreigntrust"
	"twstock/internal/industryflow"
	"twstock/internal/marketdata"
	"twstock/internal/provider"
)

type postcloseRelease struct {
	source, dataset, name string
	due                   time.Time
}

// Register the complete calendar before any lane needs to yield. Catch up days missed
// while offline, but do not reinterpret historical repair jobs as new daily runs.
func (w *Worker) PlanPostclose(ctx context.Context, now time.Time) error {
	now = now.In(marketdata.Taipei)
	calendar, err := (marketdata.Repository{S: w.S}).Calendar(ctx)
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(7712368,hashtext(current_schema()))"); err != nil {
			return err
		}
		today := now.Format("2006-01-02")
		epoch, err := tx.Exec(ctx, `INSERT INTO settings(key,value) VALUES('postclose-start-date',to_jsonb($1::text)) ON CONFLICT DO NOTHING`, today)
		if err != nil {
			return err
		}
		if epoch.RowsAffected() > 0 {
			if err = adoptPostclose(ctx, tx, today); err != nil {
				return err
			}
		}
		var first string
		if err := tx.QueryRow(ctx, `SELECT least(coalesce(max(day),$1::date),coalesce(min(day) FILTER(WHERE finished_at IS NULL),$1::date),$1::date)::text
        FROM postclose_days WHERE day>=(SELECT (value#>>'{}')::date FROM settings WHERE key='postclose-start-date')`, today).Scan(&first); err != nil {
			return err
		}
		day, err := time.ParseInLocation("2006-01-02", first, now.Location())
		if err != nil {
			return err
		}
		for ; !day.After(now.AddDate(0, 0, 1)); day = day.AddDate(0, 0, 1) {
			date := day.Format("2006-01-02")
			var open, closed, chipEnabled, finished bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM calendar WHERE date=$1 AND is_open),
   EXISTS(SELECT 1 FROM market_holidays WHERE date=$1) OR EXISTS(SELECT 1 FROM calendar WHERE date=$1 AND market='all' AND NOT is_open),
   EXISTS(SELECT 1 FROM settings WHERE key='chip-history-enabled' AND value='true'::jsonb),
   EXISTS(SELECT 1 FROM postclose_days WHERE day=$1 AND finished_at IS NOT NULL)`, date).Scan(&open, &closed, &chipEnabled, &finished); err != nil {
				return err
			}
			if finished {
				continue
			}
			releases := []postcloseRelease{}
			for _, s := range provider.ReleaseSchedules() {
				if !s.Allowed(day, open, closed) {
					continue
				}
				source := "stock"
				if s.Dataset == "TaiwanStockKBar" {
					source = "minute"
				} else if s.OnDemand {
					continue
				}
				releases = append(releases, postcloseRelease{source, s.Dataset, s.Name, s.Due(day)})
				if s.Dataset == "TaiwanStockPrice" {
					releases = append(releases, postcloseRelease{"pipeline", "daily", "核心匯入、分析與查核", s.Due(day)})
					if chipEnabled {
						releases = append(releases, postcloseRelease{"chips", "chip-market-daily", "全市場每日籌碼", day.Add(19 * time.Hour)})
					}
				}
			}
			if calendar[date] {
				for _, s := range marketdata.Schedules {
					due, err := time.ParseInLocation("2006-01-02 15:04", date+" "+s.Time, now.Location())
					if err != nil {
						return err
					}
					releases = append(releases, postcloseRelease{"market", s.Dataset, s.Name, due})
				}
			}
			// A calendar correction may cancel a future release. Preserve issued work.
			keys := make([]string, 0, len(releases))
			for _, r := range releases {
				keys = append(keys, r.source+"/"+r.dataset)
			}
			if _, err := tx.Exec(ctx, `DELETE FROM postclose_releases r WHERE day=$1 AND NOT(source||'/'||dataset=ANY($2::text[])) AND dispatched_at IS NULL
   AND NOT EXISTS(SELECT 1 FROM postclose_work w WHERE (w.day,w.source,w.dataset)=(r.day,r.source,r.dataset))
   AND NOT EXISTS(SELECT 1 FROM dataset_schedule_runs s WHERE s.target_date=r.day AND s.dataset=r.dataset AND s.job_id IS NOT NULL)`, date, keys); err != nil {
				return err
			}
			if len(releases) == 0 {
				_, err := tx.Exec(ctx, `DELETE FROM postclose_days d WHERE day=$1 AND NOT EXISTS(SELECT 1 FROM postclose_releases r WHERE r.day=d.day)`, date)
				if err != nil {
					return err
				}
				continue
			}
			earliest := releases[0].due
			for _, r := range releases {
				if r.due.Before(earliest) {
					earliest = r.due
				}
			}
			if _, err := tx.Exec(ctx, `INSERT INTO postclose_days(day,starts_at) VALUES($1,$2) ON CONFLICT(day) DO UPDATE SET starts_at=least(postclose_days.starts_at,excluded.starts_at) WHERE excluded.starts_at<postclose_days.starts_at`, date, earliest); err != nil {
				return err
			}
			b := &pgx.Batch{}
			for _, r := range releases {
				b.Queue(`INSERT INTO postclose_releases(day,source,dataset,name,due_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, date, r.source, r.dataset, r.name, r.due)
			}
			if err := tx.SendBatch(ctx, b).Close(); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE postclose_days SET starts_at=r.first_due FROM
   (SELECT min(due_at) first_due FROM postclose_releases WHERE day=$1) r WHERE day=$1 AND starts_at<>r.first_due`, date); err != nil {
				return err
			}
		}
		return nil
	})
}

// Run only after all participating dispatchers have had an opportunity to publish
// their work. The missing quality successor and unissued releases are explicit blockers.
func (w *Worker) closePostclose(ctx context.Context, now time.Time) error {
	_, err := w.S.DB.Exec(ctx, `UPDATE postclose_days d SET finished_at=$1 WHERE finished_at IS NULL AND starts_at<=$1
 AND NOT EXISTS(SELECT 1 FROM postclose_release_status s WHERE s.day=d.day AND
 (s.due_at>$1 OR s.state NOT IN ('completed','completed_with_errors')))`, now)
	return err
}

func (w *Worker) runSchedules(ctx context.Context) {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	last := time.Time{}
	for ctx.Err() == nil {
		now := store.TaipeiNow()
		if err := w.advancePipelines(ctx); err != nil {
			log.Printf("pipeline: %v", err)
		}
		if time.Since(last) >= time.Minute {
			if err := w.dispatchPostclose(ctx, now); err != nil {
				log.Printf("postclose schedule: %v", err)
			}
			if err := w.syncCapital(ctx, now); err != nil {
				log.Printf("paid capital: %v", err)
			}
			if err := w.syncCompanyBusiness(ctx); err != nil {
				log.Printf("company business: %v", err)
			}
			if err := w.syncInsiderHoldings(ctx, now); err != nil {
				log.Printf("insider holdings: %v", err)
			}
			if err := w.scheduleSITCAHoldings(ctx); err != nil {
				log.Printf("fund holdings: %v", err)
			}
			if err := w.syncETFQuarterHoldings(ctx, now); err != nil {
				log.Printf("ETF quarter holdings: %v", err)
			}
			if err := w.syncETFIssuerHoldings(ctx, now); err != nil {
				log.Printf("ETF issuer portfolios: %v", err)
			}
			if err := w.syncDealerHistory(ctx); err != nil {
				log.Printf("dealer history: %v", err)
			}
			if err := w.scheduleInstitutionCheck(ctx); err != nil {
				log.Printf("institution check: %v", err)
			}
			if err := w.scheduleMarginCheck(ctx); err != nil {
				log.Printf("margin check: %v", err)
			}
			if err := w.scheduleLendingCheck(ctx); err != nil {
				log.Printf("lending check: %v", err)
			}
			if err := w.scheduleValuationCheck(ctx); err != nil {
				log.Printf("valuation check: %v", err)
			}
			if err := w.scheduleRevenueCheck(ctx, now); err != nil {
				log.Printf("revenue check: %v", err)
			}
			if err := w.scheduleMinuteHistory(ctx, now); err != nil {
				log.Printf("minute history: %v", err)
			}
			if err := w.syncBankDays(ctx, now, 20*time.Second); err != nil {
				log.Printf("bank days: %v", err)
			}
			if err := w.scheduleInsiderHistory(ctx); err != nil {
				log.Printf("insider history: %v", err)
			}
			if err := w.syncOfficialListings(ctx, now); err != nil {
				log.Printf("official listings: %v", err)
			}
			if err := foreigntrust.Sync(ctx, w.S, now.Format(time.DateOnly), 20*time.Second); err != nil {
				log.Printf("foreign and trust ranks: %v", err)
			}
			if err := industryflow.Sync(ctx, w.S, now.Format(time.DateOnly), 20*time.Second); err != nil {
				log.Printf("industry flow: %v", err)
			}
			if err := valuation.Sync(ctx, w.S, now.Format(time.DateOnly), 20*time.Second); err != nil {
				log.Printf("valuation days: %v", err)
			}
			if err := shareaction.Sync(ctx, w.S, now.Format(time.DateOnly), 20*time.Second); err != nil {
				log.Printf("share actions: %v", err)
			}
			if err := w.syncExchangeNotices(ctx, now); err != nil {
				log.Printf("exchange notices: %v", err)
			}
			if err := disposition.Sync(ctx, w.S, now, 20*time.Second); err != nil {
				log.Printf("disposition watch: %v", err)
			}
			if err := w.sendDispositionMail(ctx, now); err != nil {
				log.Printf("disposition mail: %v", err)
			}
			last = time.Now()
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (w *Worker) dispatchPostclose(ctx context.Context, now time.Time) error {
	if err := w.PlanPostclose(ctx, now); err != nil {
		return err
	}
	if err := w.scheduleReleases(ctx, now); err != nil {
		return err
	}
	if err := w.scheduleChipMarket(ctx, now); err != nil {
		return err
	}
	if err := w.scheduleDividendCoverage(ctx, now); err != nil {
		return err
	}
	var enabled bool
	if err := w.S.DB.QueryRow(ctx, "SELECT enabled AND sponsor_verified FROM providers WHERE id='finmind'").Scan(&enabled); err != nil {
		return err
	}
	published := now
	if now.Hour() < 16 {
		published = now.AddDate(0, 0, -1)
	}
	if enabled {
		if err := w.scheduleMinuteCorrections(ctx, published.Format("2006-01-02")); err != nil {
			return err
		}
	}
	// All eligible targets have been linked, including an empty watchlist or a disabled feed.
	if _, err := w.S.DB.Exec(ctx, `UPDATE postclose_releases r SET dispatched_at=$1 FROM postclose_days d
 WHERE d.day=r.day AND d.finished_at IS NULL AND r.dispatched_at IS NULL AND r.due_at<=$1
 AND ((r.source='minute' AND ($2 OR NOT EXISTS(
 SELECT 1 FROM instruments i WHERE i.kind IN ('stock','etf') AND (EXISTS(SELECT 1 FROM watchlists w JOIN users u ON u.id=w.user_id AND u.role='admin' AND u.status='active' WHERE w.symbol=i.symbol)
 OR EXISTS(SELECT 1 FROM intraday_interest v WHERE v.symbol=i.symbol AND v.date=r.day)) AND NOT EXISTS(SELECT 1 FROM official_minute_days m WHERE m.symbol=i.symbol AND m.date=r.day)))) OR (r.source='chips' AND (EXISTS(SELECT 1 FROM jobs j WHERE j.params->>'purpose'='chip-market-daily' AND j.params->>'end'=r.day::text)
 OR NOT EXISTS(SELECT 1 FROM settings WHERE key='chip-history-enabled' AND value='true'::jsonb)
 OR (NOT EXISTS(SELECT 1 FROM prices WHERE date=r.day) AND EXISTS(SELECT 1 FROM dataset_schedule_runs s WHERE s.dataset='TaiwanStockPrice' AND s.target_date=r.day AND s.state IN ('completed','completed_with_errors'))))))`, now, enabled); err != nil {
		return err
	}
	if err := w.scheduleDailyRetry(ctx); err != nil {
		return err
	}
	if err := w.reconcileBrokerAbsences(ctx); err != nil {
		return err
	}
	if err := w.restorePostcloseGaps(ctx); err != nil {
		return err
	}
	return w.closePostclose(ctx, now)
}

// Link previously prepared items before the scheduled parent's new items become
// visible. Exact ranges keep a one-day recheck from admitting a month of history.
func reusePostcloseItems(ctx context.Context, tx pgx.Tx, j job) error {
	var source string
	switch j.Params.Purpose {
	case "chip-market-daily":
		source = "chips"
	case "tracked-branches", "release-dataset":
		source = "stock"
	default:
		return nil
	}
	_, err := tx.Exec(ctx, `WITH matches AS MATERIALIZED (
 SELECT n.id,r.day,r.source,r.dataset,o.job_id,o.id original_id,n.symbol,n.dataset item_dataset,n.start_date
 FROM job_items n JOIN postclose_releases r ON r.day=$2 AND r.source=$3 AND (r.source='chips' OR r.dataset=n.dataset)
 JOIN postclose_days d ON d.day=r.day AND d.finished_at IS NULL
 CROSS JOIN LATERAL (SELECT i.job_id,i.id FROM job_items i JOIN jobs p ON p.id=i.job_id WHERE i.job_id<>n.job_id
 AND (i.dataset,i.symbol,i.start_date,i.end_date)=(n.dataset,n.symbol,n.start_date,n.end_date)
 AND i.state IN ('pending','running') AND p.kind='datasets' AND p.state NOT IN ('completed','completed_with_errors')
 ORDER BY i.id LIMIT 1)o WHERE n.job_id=$1 AND n.state='pending'
 ), linked AS (INSERT INTO postclose_shared_items(day,source,dataset,job_id,symbol,item_dataset,item_day,exact_item_id)
 SELECT day,source,dataset,job_id,symbol,item_dataset,start_date,original_id FROM matches ON CONFLICT DO NOTHING)
 DELETE FROM job_items n USING matches m WHERE n.id=m.id`, j.ID, j.Params.End, source)
	return err
}

// At upgrade, adopt real outstanding releases, without inventing missed work
// for dates from before this coordinator existed.
func adoptPostclose(ctx context.Context, tx pgx.Tx, today string) error {
	keys, names := []string{}, []string{}
	for _, s := range marketdata.Schedules {
		keys = append(keys, s.Dataset)
		names = append(names, s.Name)
	}
	_, err := tx.Exec(ctx, `WITH pending AS MATERIALIZED(
 SELECT m.date AS day,'market' AS src,m.dataset,c.name,m.due_at FROM market_schedule_runs m
 JOIN unnest($2::text[],$3::text[]) c(dataset,name) USING(dataset) JOIN jobs j ON j.id=m.job_id
 WHERE m.date<$1 AND j.state NOT IN ('completed','completed_with_errors')
 UNION ALL SELECT s.target_date,'stock',s.dataset,s.dataset,s.due_at FROM dataset_schedule_runs s
 JOIN jobs j ON j.id=s.job_id WHERE s.target_date<$1 AND s.dataset<>'TaiwanStockKBar'
 AND j.state NOT IN ('completed','completed_with_errors')
 UNION ALL SELECT (j.params->>'end')::date,'pipeline','daily','核心匯入、分析與查核',coalesce(j.started_at,j.created_at)
 FROM jobs j WHERE j.kind='daily' AND j.params->>'end'<$1::date::text AND j.pipeline_id=j.id
 AND (j.state NOT IN ('completed','completed_with_errors') OR EXISTS(SELECT 1 FROM jobs x WHERE x.pipeline_id=j.id AND x.state NOT IN ('completed','completed_with_errors'))
 OR (j.checkpoint->>'closed_session' IS DISTINCT FROM 'true' AND NOT EXISTS(SELECT 1 FROM jobs x WHERE x.pipeline_id=j.id AND x.stage='quality')))
 UNION ALL SELECT (j.params->>'end')::date,'chips','chip-market-daily','全市場每日籌碼',j.created_at FROM jobs j
 WHERE j.params->>'purpose'='chip-market-daily' AND j.params->>'end'<$1::date::text AND j.state NOT IN ('completed','completed_with_errors')
 UNION ALL SELECT (j.params->>'end')::date,'minute','TaiwanStockKBar','個股分鐘校正',j.created_at FROM jobs j
 WHERE j.params->>'purpose'='minute-correction' AND j.params->>'end'<$1::date::text AND j.state NOT IN ('completed','completed_with_errors')
 ), days AS (INSERT INTO postclose_days(day,starts_at) SELECT day,min(due_at) FROM pending GROUP BY day ON CONFLICT DO NOTHING RETURNING day)
 INSERT INTO postclose_releases(day,source,dataset,name,due_at,dispatched_at) SELECT p.day,p.src,p.dataset,p.name,min(p.due_at),min(p.due_at)
 FROM pending p JOIN days d USING(day) GROUP BY p.day,p.src,p.dataset,p.name ON CONFLICT DO NOTHING`, today, keys, names)
	if err != nil {
		return err
	}
	// Before this migration an activity check could point at a 91-day
	// bootstrap. Adopt only requested sessions from that original parent.
	_, err = tx.Exec(ctx, `INSERT INTO postclose_shared_items(day,source,dataset,job_id,symbol,item_dataset,item_day,exact_item_id)
    SELECT r.day,r.source,r.dataset,i.job_id,i.symbol,i.dataset,i.start_date,i.id FROM postclose_releases r
    JOIN market_schedule_runs m ON m.date=r.day AND m.dataset=r.dataset JOIN jobs j ON j.id=m.job_id
    JOIN LATERAL (SELECT c.date FROM market_calendar c WHERE c.is_open AND c.date<=r.day ORDER BY c.date DESC LIMIT 5)c ON true
    JOIN job_items i ON i.job_id=j.id AND i.dataset=r.dataset AND i.start_date=c.date AND i.end_date=c.date
    WHERE r.source='market' AND (j.params->>'purpose' IS DISTINCT FROM r.dataset OR j.params->>'end' IS DISTINCT FROM r.day::text)
    ON CONFLICT DO NOTHING`)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO postclose_shared_items(day,source,dataset,job_id,symbol,item_dataset,item_day)
 SELECT r.day,r.source,r.dataset,j.id,s.symbol,r.dataset,r.day FROM postclose_releases r JOIN jobs j ON j.params->>'end'=r.day::text
 CROSS JOIN LATERAL jsonb_array_elements_text(nullif(j.params->'symbols','null')) s(symbol)
 WHERE r.source='minute' AND j.params->>'purpose'='minute-correction' AND j.state NOT IN ('completed','completed_with_errors') ON CONFLICT DO NOTHING`)
	return err
}
