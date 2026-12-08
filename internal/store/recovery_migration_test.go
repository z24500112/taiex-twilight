package store

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"net/url"
	"os"
	"testing"
	"time"
)

func TestRecoveryMigrationPreservesFailuresAndDeduplicates(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	ctx := context.Background()
	admin, e := pgxpool.New(ctx, dsn)
	if e != nil {
		t.Fatal(e)
	}
	schema := fmt.Sprintf("recovery_upgrade_test_%d", time.Now().UnixNano())
	quoted := pgx.Identifier{schema}.Sanitize()
	if _, e = admin.Exec(ctx, "CREATE SCHEMA "+quoted); e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { admin.Exec(ctx, "DROP SCHEMA "+quoted+" CASCADE"); admin.Close() })
	u, _ := url.Parse(dsn)
	q := u.Query()
	q.Set("search_path", schema)
	u.RawQuery = q.Encode()
	legacy, e := pgxpool.New(ctx, u.String())
	if e != nil {
		t.Fatal(e)
	}
	// Apply the previous schema, then exercise the actual embedded upgrade SQL.
	_, e = legacy.Exec(ctx, `CREATE TABLE schema_migrations(name text PRIMARY KEY,applied_at timestamptz DEFAULT now());
 INSERT INTO schema_migrations(name) VALUES('025_recovery_evidence.sql'),('027_market_activity_dedupe.sql'),('030_futures_tick_evidence.sql'),('032_historical_minute_ticks.sql'),('043_postclose_progress.sql'),('044_broker_absences.sql'),('047_job_groups.sql'),('048_trading_gap_checks.sql'),('054_zero_cumulative_gaps.sql');`)
	legacy.Close()
	if e != nil {
		t.Fatal(e)
	}
	s, e := Open(ctx, u.String())
	if e != nil {
		t.Fatal(e)
	}
	defer s.DB.Close()
	_, e = s.DB.Exec(ctx, `INSERT INTO jobs(id,kind,state,total,done,failed,params) VALUES
 (101,'datasets','completed_with_errors',1,1,1,'{"purpose":"intraday-recovery"}'),
 (102,'datasets','completed_with_errors',1,1,1,'{"purpose":"intraday-recovery"}'),
 (103,'datasets','completed_with_errors',1,1,1,'{}'),(104,'datasets','paused',1,0,0,'{}');
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,state,attempts,row_count,message) VALUES
 (101,'2330','TaiwanStockKBar','2026-11-17','2026-11-17','failed',3,200,'來源仍缺資料，保留缺口並等待後續修訂'),
 (102,'2330','TaiwanStockKBar','2026-11-17','2026-11-17','failed',3,200,'來源仍缺資料，保留缺口並等待後續修訂'),
 (103,'2303','TaiwanStockKBar','2026-11-17','2026-11-17','failed',3,0,'來源請求失敗，已達本輪重試次數'),
 (104,'2308','TaiwanStockKBar','2026-11-17','2026-11-17','pending',2,0,'管理者暫停');
 DELETE FROM schema_migrations WHERE name IN ('025_recovery_evidence.sql','030_futures_tick_evidence.sql','032_historical_minute_ticks.sql','043_postclose_progress.sql','044_broker_absences.sql','047_job_groups.sql','048_trading_gap_checks.sql');`)
	if e != nil {
		t.Fatal(e)
	}
	if e = s.Migrate(ctx); e != nil {
		t.Fatal(e)
	}
	if e = s.Migrate(ctx); e != nil {
		t.Fatal("restart reapplied migration", e)
	}
	for _, tc := range []struct {
		id       int
		state    string
		resolved bool
	}{{101, "completed_with_errors", true}, {102, "waiting", false}, {103, "completed_with_errors", false}, {104, "paused", false}} {
		var state string
		var resolved bool
		if e = s.DB.QueryRow(ctx, `SELECT state,resolved_at IS NOT NULL FROM jobs WHERE id=$1`, tc.id).Scan(&state, &resolved); e != nil {
			t.Fatal(e)
		}
		if state != tc.state || resolved != tc.resolved {
			t.Fatal(tc, state, resolved)
		}
	}
	var n int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_attempt_history WHERE state='failed'`).Scan(&n)
	if n != 3 {
		t.Fatal("original failure evidence lost", n)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items WHERE state='pending' AND retry_kind='source_missing' AND attempts=3`).Scan(&n)
	if n != 1 {
		t.Fatal("duplicate retry or attempts reset", n)
	}
}

func TestMissingDataRetryIsBoundedAndDoesNotReset(t *testing.T) {
	for _, tc := range []struct {
		attempt int
		delay   time.Duration
	}{{1, 30 * time.Minute}, {2, time.Hour}, {3, 24 * time.Hour}, {5, 24 * time.Hour}, {6, 7 * 24 * time.Hour}, {100, 7 * 24 * time.Hour}} {
		if got := MissingDataRetry(tc.attempt); got != tc.delay {
			t.Fatal(tc, got)
		}
	}
}
