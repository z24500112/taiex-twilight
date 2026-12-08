package jobs

import (
	"context"
	"errors"
	"log"
	"os"
	"time"

	"twstock/internal/provider"
)

// runUsageSync reads the source's own count of the last hour every ten
// minutes, so that requests made outside this site with the same token (the
// member's own queries, another tool) enter the budget, and a count this
// site kept too high is corrected.
func (w *Worker) runUsageSync(ctx context.Context) {
	for ctx.Err() == nil {
		if err := w.syncUsage(ctx); err != nil && ctx.Err() == nil {
			log.Printf("provider usage: %v", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(10 * time.Minute):
		}
	}
}

func (w *Worker) syncUsage(ctx context.Context) error {
	c, _, err := w.client(ctx)
	var pe *provider.Error
	if errors.As(err, &pe) && pe.Kind == "disabled" {
		return nil
	}
	if err != nil {
		return err
	}
	// A simulated source (tests, FINMIND_BASE_URL) has no usage endpoint
	// unless one is named.
	if c.Token == "" || (os.Getenv("FINMIND_BASE_URL") != "" && os.Getenv("FINMIND_USAGE_URL") == "") {
		return nil
	}
	c.Before = func(ctx context.Context) error { return provider.WaitBudget(ctx, w.S, true) }
	usage, err := c.Usage(ctx)
	if err != nil {
		return err
	}
	if n := provider.N(usage, "used"); n != nil {
		return provider.SyncUsage(ctx, w.S, int(*n))
	}
	return nil
}
