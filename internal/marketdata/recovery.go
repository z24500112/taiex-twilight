package marketdata

import (
	"context"
	"time"
	"twstock/internal/store"
)

// How often resolved ranges older than a few days are checked again.
const recoveryReview = time.Hour

func (w *Worker) recoverIntraday(ctx context.Context, now time.Time) error {
	if e := w.S.DiscoverRecoveryGaps(ctx, now); e != nil {
		return e
	}
	if e := w.S.AuditStockSessions(ctx, now); e != nil {
		return e
	}
	if now.Sub(w.reviewed) >= recoveryReview {
		if e := w.S.RefreshRecoveries(ctx, now); e != nil {
			return e
		}
		w.reviewed = now
	} else if e := w.S.RefreshRecentRecoveries(ctx, now); e != nil {
		return e
	}
	targets, e := w.S.RecoveryTargets(ctx, "market", now)
	if e != nil {
		return e
	}
	for _, t := range targets {
		id, e := w.S.RecoveryJob(ctx, t, now)
		if e != nil {
			return e
		}
		if id == 0 {
			id, e = w.Queue(ctx, store.RecoveryKey(t, now), t.Date, []Task{{Product: t.Symbol, Dataset: t.Dataset, Start: t.Date, End: t.Date}}, nil)
			if e != nil {
				return e
			}
		}
		if e = w.S.LinkRecovery(ctx, t, id, now); e != nil {
			return e
		}
	}
	return w.S.RefreshRecentRecoveries(ctx, now)
}
