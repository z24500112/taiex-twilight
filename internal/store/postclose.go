package store

import (
	"context"
	"time"
)

// Materialize once per claim, including the empty (normal daytime) case. A NULL item
// admits the whole scheduled job. Zero admits preparation of a shared parent only.
func PostcloseClaimCTE(clock string) string {
	return `WITH clock(at) AS (SELECT ` + clock + `::timestamptz), active_days AS MATERIALIZED (
 SELECT day FROM postclose_days WHERE finished_at IS NULL AND starts_at<=(SELECT at FROM clock)
), grants AS MATERIALIZED (
 SELECT w.job_id,w.item_id,w.next_run FROM postclose_work w JOIN active_days a USING(day)
 JOIN postclose_releases r USING(day,source,dataset)
 WHERE r.due_at<=(SELECT at FROM clock) AND w.state NOT IN ('completed','completed_with_errors')
) `
}

const PostcloseParent = `(jobs.id IN (
 SELECT job_id FROM grants WHERE item_id IS NULL OR item_id=0 OR next_run<=(SELECT at FROM clock)
))`

const PostcloseItem = `(i.job_id IN (SELECT job_id FROM grants WHERE item_id IS NULL)
 OR i.id IN (SELECT item_id FROM grants WHERE item_id>0))`

// Keep the held field for older dashboards. Active releases now affect priority only.
func (s *Store) PostcloseStatus(ctx context.Context, at time.Time) (map[string]any, error) {
	var active bool
	var next *time.Time
	err := s.DB.QueryRow(ctx, PostcloseClaimCTE("$1")+`SELECT EXISTS(SELECT 1 FROM active_days),
 (SELECT min(starts_at) FROM postclose_days WHERE finished_at IS NULL AND starts_at>$1)`, at).Scan(&active, &next)
	if err != nil {
		return nil, err
	}
	pending, err := s.JSON(ctx, `SELECT to_jsonb(x) FROM (SELECT r.day,r.name,r.source,r.dataset,r.due_at,r.state,r.next_retry
 FROM postclose_release_status r JOIN postclose_days d USING(day) WHERE d.starts_at<=$1 AND r.state NOT IN ('completed','completed_with_errors')
 ORDER BY r.day,r.due_at,r.source,r.dataset)x`, at)
	return map[string]any{"active": active, "held": 0, "next_start": next, "pending": pending}, err
}
