package news

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"time"

	"twstock/internal/store"
)

// Interval is how often the feeds are read (user, 2026-12-20: every ten
// minutes, weekends too: the world does not close).
const Interval = 10 * time.Minute

// KeepDays is how long a headline is kept.
const KeepDays = 14

const lockID = 7712372

// Poller reads every feed each Interval into news_items; the market worker
// runs it. A feed that cannot be read keeps its headlines and says why in
// news_feeds, the others go on.
type Poller struct {
	S      *store.Store
	Client *http.Client
	Now    func() time.Time
	// Pause is the wait between pages of the consensus list; zero is a second.
	Pause time.Duration
}

func (p *Poller) now() time.Time {
	if p.Now != nil {
		return p.Now()
	}
	return time.Now()
}

func (p *Poller) client() *http.Client {
	if p.Client != nil {
		return p.Client
	}
	return &http.Client{Timeout: 20 * time.Second}
}

// Run reads the feeds until ctx ends; only one poller runs.
func (p *Poller) Run(ctx context.Context) error {
	conn, err := p.S.DB.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()
	var locked bool
	if err = conn.QueryRow(ctx, `SELECT pg_try_advisory_lock($1, hashtext(current_schema()))`, lockID).Scan(&locked); err != nil {
		return err
	}
	if !locked {
		return fmt.Errorf("新聞抓取已在執行")
	}
	defer conn.Exec(context.Background(), `SELECT pg_advisory_unlock($1, hashtext(current_schema()))`, lockID)
	for {
		p.Poll(ctx)
		if err := p.PollConsensus(ctx); err != nil && ctx.Err() == nil {
			log.Printf("consensus: %v", err)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(Interval):
		}
	}
}

// Poll reads each feed once and drops what is older than KeepDays.
func (p *Poller) Poll(ctx context.Context) map[string]error {
	started := time.Now()
	out := map[string]error{}
	counts := ""
	for _, feed := range Feeds {
		n, err := p.poll(ctx, feed)
		out[feed] = err
		if ctx.Err() != nil {
			return out
		}
		var partial *PartialError
		if errors.As(err, &partial) {
			counts += fmt.Sprintf(" %s %d 則（%v）", feed, n, err)
		} else if err != nil {
			counts += fmt.Sprintf(" %s 失敗（%v）", feed, err)
		} else {
			counts += fmt.Sprintf(" %s %d 則", feed, n)
		}
	}
	if _, err := p.S.DB.Exec(ctx, `DELETE FROM news_items WHERE published_at < $1`, p.now().AddDate(0, 0, -KeepDays)); err != nil && ctx.Err() == nil {
		log.Printf("news: %v", err)
	}
	log.Printf("news:%s，耗時 %.1f 秒", counts, time.Since(started).Seconds())
	return out
}

func (p *Poller) poll(ctx context.Context, feed string) (int, error) {
	now := p.now()
	if _, err := p.S.DB.Exec(ctx, `INSERT INTO news_feeds(feed,last_attempt_at) VALUES($1,$2)
		ON CONFLICT (feed) DO UPDATE SET last_attempt_at=excluded.last_attempt_at`, feed, now); err != nil {
		return 0, err
	}
	items, err := Fetch(ctx, p.client(), feed, now)
	// Some sources missed this time: the others' headlines are kept, and
	// which missed is noted without counting the feed as failed.
	note := ""
	var partial *PartialError
	if errors.As(err, &partial) {
		note, err = partial.Error(), nil
	}
	if err == nil && len(items) == 0 {
		err = &SourceError{"來源沒有回傳新聞"}
	}
	if err == nil {
		err = p.save(ctx, feed, items, now)
	}
	if err != nil {
		reason := "讀取失敗"
		var source *SourceError
		if errors.As(err, &source) {
			reason = source.Text
		}
		if ctx.Err() == nil {
			p.S.DB.Exec(ctx, `UPDATE news_feeds SET last_error=left($2,200) WHERE feed=$1`, feed, reason)
		}
		return 0, err
	}
	_, err = p.S.DB.Exec(ctx, `UPDATE news_feeds SET last_success_at=$2,last_error=left($4,200),item_count=$3 WHERE feed=$1`, feed, now, len(items), note)
	if err == nil && note != "" {
		err = partial
	}
	return len(items), err
}

// save writes the headlines; a stock a source tags is kept only when it is a
// listed stock, with the site's own name for it.
func (p *Poller) save(ctx context.Context, feed string, items []Item, now time.Time) error {
	var codes []string
	for _, item := range items {
		codes = append(codes, item.Codes...)
	}
	names := map[string]string{}
	if len(codes) > 0 {
		rows, err := p.S.DB.Query(ctx, `SELECT symbol,name FROM instruments WHERE symbol=ANY($1)`, codes)
		if err != nil {
			return err
		}
		for rows.Next() {
			var symbol, name string
			if err = rows.Scan(&symbol, &name); err != nil {
				rows.Close()
				return err
			}
			names[symbol] = name
		}
		rows.Close()
		if err = rows.Err(); err != nil {
			return err
		}
	}
	tx, err := p.S.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	for _, item := range items {
		stocks := []Stock{}
		for _, code := range item.Codes {
			if name, ok := names[code]; ok {
				stocks = append(stocks, Stock{Symbol: code, Name: name})
			}
		}
		tagged, _ := json.Marshal(stocks)
		if _, err = tx.Exec(ctx, `INSERT INTO news_items(feed,external_id,title,summary,url,publisher,published_at,stocks,fetched_at)
			VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
			ON CONFLICT (feed,external_id) DO UPDATE SET title=excluded.title,summary=excluded.summary,url=excluded.url,
			publisher=excluded.publisher,published_at=excluded.published_at,stocks=excluded.stocks,fetched_at=excluded.fetched_at`,
			feed, item.ExternalID, item.Title, item.Summary, item.URL, item.Publisher, item.PublishedAt, tagged, now); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

func (p *Poller) consensusPause() time.Duration {
	if p.Pause > 0 {
		return p.Pause
	}
	return time.Second
}
