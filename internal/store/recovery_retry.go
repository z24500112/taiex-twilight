package store

import (
	"context"
	"time"
)

// A later successful fetch of every failed source resolves that old incident.
// Keep its original report/counters. New source failures belong to their new run.
func (s *Store) ResolveSourceFailures(ctx context.Context) error {
	_, e := s.DB.Exec(ctx, `UPDATE jobs j SET resolved_at=now(),resolution='先前失敗的官方來源均已於後續查核更新成功；原查核報告保留'
 WHERE j.kind='quality_audit' AND j.state='completed_with_errors' AND j.resolved_at IS NULL
 AND jsonb_typeof(j.report->'sources')='object'
 AND EXISTS(SELECT 1 FROM jsonb_each_text(j.report->'sources') x WHERE x.value<>'')
 AND NOT EXISTS(SELECT 1 FROM jsonb_each_text(j.report->'sources') x WHERE x.value<>''
 AND NOT EXISTS(SELECT 1 FROM quality_sources q WHERE q.id=x.key AND q.error='' AND q.last_success>j.updated_at))`)
	return e
}

// Keep one durable item. Three prompt checks, then daily and finally weekly
// revision checks; restart and quota waits never reset the attempt counter.
func MissingDataRetry(attempt int) time.Duration {
	if attempt <= 1 {
		return 30 * time.Minute
	}
	if attempt == 2 {
		return time.Hour
	}
	if attempt < 6 {
		return 24 * time.Hour
	}
	return 7 * 24 * time.Hour
}
