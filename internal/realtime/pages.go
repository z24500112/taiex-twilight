package realtime

import (
	"context"
	"sync"
)

// Page is what the minute candles of one stock over one range are made of,
// for every interval alike. Nobody changes it once it is kept.
type Page struct {
	Rows         []Bar
	Market       string
	Periods      []map[string]any
	TradingDates []string
}

// pageLimit bounds what one calculation holds: about 4 MB a page of ninety
// days. The first pages are kept, since a script reads them in the same order
// for each of its intervals.
const pageLimit = 12

type pages struct {
	mu   sync.Mutex
	kept map[string]*Page
}

type pagesKey struct{}

// WithPages lets the reads of one calculation share the minutes behind their
// candles: a script that asks for 1, 5 and 15 minutes of a stock reads the
// same rows three times otherwise.
func WithPages(ctx context.Context) context.Context {
	if ctx.Value(pagesKey{}) != nil {
		return ctx
	}
	return context.WithValue(ctx, pagesKey{}, &pages{kept: map[string]*Page{}})
}

// KeptPage is the page read before under this context, or the one read makes.
// Without WithPages every call reads.
func KeptPage(ctx context.Context, key string, read func() (*Page, error)) (*Page, error) {
	p, _ := ctx.Value(pagesKey{}).(*pages)
	if p == nil {
		return read()
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if page := p.kept[key]; page != nil {
		return page, nil
	}
	page, err := read()
	if err == nil && len(p.kept) < pageLimit {
		p.kept[key] = page
	}
	return page, err
}
