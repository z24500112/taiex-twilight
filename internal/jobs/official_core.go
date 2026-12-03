package jobs

import (
	"context"
	"errors"
	"github.com/jackc/pgx/v5"
	"strings"
	"time"
	"twstock/internal/provider"
	"twstock/internal/store"
)

func (w *Worker) officialCoreStep(ctx context.Context, j job) error {
	it, e := w.claimItem(ctx, j)
	if e == pgx.ErrNoRows {
		return w.settleItems(ctx, j)
	}
	if e != nil {
		return e
	}
	// The coordinator executes one official-source request at a time.
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(2 * time.Second):
	}
	parts := strings.Split(it.Dataset, ":")
	var report map[string]any
	save := func() error {
		var err error
		if parts[2] == "shares" {
			if parts[1] == "twse" {
				report, err = w.officialShares(ctx, it.End)
			} else {
				report, err = w.officialEmergingShares(ctx, it.End)
			}
		} else {
			report, err = w.officialDay(ctx, parts[1], it.End, parts[2] == "institutions")
		}
		return err
	}
	e = w.completeDownload(ctx, j, it, "fetched", nil, "官方資料核對完成", 0, save)
	if e != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		var cooling *store.SourceCooldownError
		if errors.As(e, &cooling) {
			w.S.DB.Exec(ctx, `UPDATE job_items SET attempts=GREATEST(attempts-1,0) WHERE id=$1 AND execution_id=$2`, it.ID, it.Token)
			if e = w.retryItem(ctx, it, &provider.Error{Kind: "source_quota", Message: cooling.Error(), RetryAfter: cooling.RetryAfter}); e != nil {
				return e
			}
			return w.settleItems(ctx, j)
		}
		e = w.deferSourceItem(ctx, it, "官方核對仍待來源回覆")
	}
	if e != nil {
		return e
	}
	if report != nil {
		_, e = w.S.DB.Exec(ctx, `UPDATE jobs SET report=COALESCE(NULLIF(report,'{}'::jsonb),'[]'::jsonb)||$2::jsonb WHERE id=$1`, j.ID, marshal([]map[string]any{report}))
		if e != nil {
			return e
		}
	}
	return w.settleItems(ctx, j)
}
