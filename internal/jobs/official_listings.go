package jobs

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5"
	"sort"
	"time"
	"twstock/internal/provider"
)

// Durable daily claim: startup catches up, failed/crashed attempts retry in 30m.
// The existing download lane is the sole owner; no desktop automation is needed.
func (w *Worker) syncOfficialListings(ctx context.Context, now time.Time) error {
	return w.runOfficialListings(ctx, now, provider.NewOfficialWithStore(w.S).ListingSnapshot)
}

func (w *Worker) runOfficialListings(ctx context.Context, now time.Time, fetch func(context.Context, string) (provider.ListingSnapshot, error)) error {
	if now.Hour() < 6 {
		return nil
	}
	day := now.Format("2006-01-02")
	var claimed string
	err := w.S.DB.QueryRow(ctx, `INSERT INTO official_listing_runs(date,state,attempts,started_at,next_attempt)
 SELECT $1,'running',1,now(),now()+interval '30 minutes' WHERE NOT EXISTS(SELECT 1 FROM postclose_days WHERE finished_at IS NULL AND starts_at<=now())
 ON CONFLICT(date) DO UPDATE SET state='running',attempts=official_listing_runs.attempts+1,started_at=now(),next_attempt=now()+interval '30 minutes'
 WHERE official_listing_runs.state<>'completed' AND official_listing_runs.next_attempt<=now() RETURNING date::text`, day).Scan(&claimed)
	if err == pgx.ErrNoRows {
		return nil
	}
	if err != nil {
		return err
	}
	work, cancel := context.WithTimeout(ctx, 4*time.Minute)
	defer cancel()
	snapshot, err := fetch(work, day)
	if err == nil {
		err = w.applyOfficialListings(work, snapshot)
	}
	if err != nil {
		_, saveErr := w.S.DB.Exec(ctx, `UPDATE official_listing_runs SET state='failed',error=$2,next_attempt=now()+interval '30 minutes' WHERE date=$1`, day, err.Error())
		if saveErr != nil {
			return fmt.Errorf("%v; save: %w", err, saveErr)
		}
		return err
	}
	if w.Redis != nil {
		w.Redis.Incr(ctx, "query_generation")
	}
	return nil
}

type listingLocal struct {
	symbol, market, kind string
	listed, ended        *string
}

func (w *Worker) applyOfficialListings(ctx context.Context, snapshot provider.ListingSnapshot) error {
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(7712350)`); e != nil {
		return e
	}
	rows, e := tx.Query(ctx, `SELECT symbol,market,kind,listed_on::text,delisted_on::text FROM instruments WHERE kind IN ('stock','etf') FOR UPDATE`)
	if e != nil {
		return e
	}
	locals := map[string]listingLocal{}
	for rows.Next() {
		var r listingLocal
		if e = rows.Scan(&r.symbol, &r.market, &r.kind, &r.listed, &r.ended); e != nil {
			rows.Close()
			return e
		}
		locals[r.symbol] = r
	}
	rows.Close()
	if e = rows.Err(); e != nil {
		return e
	}
	// Reject a truncated feed before touching instruments. Absolute minimums live in parser.
	var previous int
	if e = tx.QueryRow(ctx, `SELECT coalesce((SELECT (summary->>'roster_count')::int FROM official_listing_runs WHERE state='completed' ORDER BY date DESC LIMIT 1),0)`).Scan(&previous); e != nil {
		return e
	}
	if previous > 0 && len(snapshot.Listings)*100 < previous*90 {
		return fmt.Errorf("官方名單較前次減少超過 10%%，保留主檔待重試")
	}
	incoming := map[string]provider.Listing{}
	for _, r := range snapshot.Listings {
		if old, ok := incoming[r.Symbol]; ok {
			if old.Date == r.Date && old.Market != r.Market {
				return fmt.Errorf("%s 官方市場互相衝突", r.Symbol)
			}
			if r.Date > snapshot.Date && old.Date <= snapshot.Date {
				continue
			}
			if old.Date > snapshot.Date && r.Date > old.Date {
				continue
			}
			if r.Date <= snapshot.Date && old.Date <= snapshot.Date && r.Date < old.Date {
				continue
			}
		}
		incoming[r.Symbol] = r
	}
	ends := map[string]provider.ListingEnd{}
	for _, r := range snapshot.Ends {
		k := r.Symbol + ":" + r.Market
		if old, ok := ends[k]; !ok || r.Date > old.Date {
			ends[k] = r
		}
	}
	added, transferred, terminated := 0, 0, 0
	verified := map[string]bool{}
	pending := []string{}
	// Sort gives deterministic replay and consistent row-lock order.
	symbols := []string{}
	for s := range incoming {
		symbols = append(symbols, s)
	}
	sort.Strings(symbols)
	for _, symbol := range symbols {
		r := incoming[symbol]
		old, exists := locals[symbol]
		if exists && r.Date > snapshot.Date {
			// A future market transfer does not end today's listing. Reconcile on its effective day.
			if (old.listed == nil || *old.listed <= snapshot.Date) && (old.ended == nil || *old.ended > snapshot.Date) {
				verified[symbol] = true
				_, e = tx.Exec(ctx, `INSERT INTO official_listing_state(symbol,checked_on,market,listed_on,delisted_on,evidence)
                    VALUES($1,$2,$3,COALESCE($4::date,'1900-01-01'),$5,$6)
                    ON CONFLICT(symbol) DO UPDATE SET checked_on=excluded.checked_on,evidence=excluded.evidence`,
					symbol, snapshot.Date, old.market, old.listed, old.ended, marshal(r))
				if e != nil {
					return e
				}
			}
			continue
		}
		var end any
		if exists && old.ended != nil && r.Date < *old.ended {
			end = *old.ended
		}
		if ev, ok := ends[symbol+":"+r.Market]; ok && ev.Date >= r.Date && ev.Date >= snapshot.Date {
			end = ev.Date
		}
		if !exists {
			added++
		}
		_, e = tx.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind,listed_on,delisted_on,isin)
   VALUES($1,$2,$3,$4,$5,$6,NULLIF($7,''))
   ON CONFLICT(symbol) DO UPDATE SET name=excluded.name,market=excluded.market,kind=excluded.kind,
   listed_on=CASE WHEN instruments.listed_on IS NULL AND NOT EXISTS(SELECT 1 FROM prices WHERE symbol=$1 AND date<$5::date) THEN excluded.listed_on ELSE instruments.listed_on END,
   isin=CASE WHEN instruments.delisted_on IS NOT NULL AND excluded.listed_on>=instruments.delisted_on
     THEN excluded.isin ELSE COALESCE(excluded.isin,instruments.isin) END,
   delisted_on=excluded.delisted_on,updated_at=now()`, symbol, r.Name, r.Market, r.Kind, r.Date, end, r.ISIN)
		if e != nil {
			return e
		}
		// Transfer closes only the former market interval, retaining every historical row.
		if exists && old.market != r.Market {
			transferred++
			_, e = tx.Exec(ctx, `UPDATE market_periods SET to_date=$3::date-1 WHERE symbol=$1 AND market<>$2 AND from_date<$3::date AND (to_date IS NULL OR to_date>=$3::date)`, symbol, r.Market, r.Date)
			if e != nil {
				return e
			}
		}
		if !exists || old.market != r.Market {
			_, e = tx.Exec(ctx, `INSERT INTO market_periods(symbol,market,from_date,source) VALUES($1,$2,$3,'official-listings') ON CONFLICT(symbol,market,from_date) DO UPDATE SET source=excluded.source,to_date=NULL`, symbol, r.Market, r.Date)
			if e != nil {
				return e
			}
		}
		_, e = tx.Exec(ctx, `INSERT INTO official_listing_state(symbol,checked_on,market,listed_on,delisted_on,evidence) VALUES($1,$2,$3,$4,$5,$6)
   ON CONFLICT(symbol) DO UPDATE SET checked_on=excluded.checked_on,market=excluded.market,listed_on=excluded.listed_on,delisted_on=excluded.delisted_on,evidence=excluded.evidence`, symbol, snapshot.Date, r.Market, r.Date, end, marshal(r))
		if e != nil {
			return e
		}
		if !exists {
			_, e = tx.Exec(ctx, `INSERT INTO instrument_events(symbol,kind,start_date,observed_on,source,source_key,url,reason,evidence)
   VALUES($1,'listing',$2::date,$3,'official-listings',$1||':'||$2::text,$4,'官方掛牌名單',$5) ON CONFLICT DO NOTHING`, symbol, r.Date, snapshot.Date, r.URL, marshal(r))
			if e != nil {
				return e
			}
		}
		if r.Date <= snapshot.Date && (end == nil || end.(string) > snapshot.Date) {
			verified[symbol] = true
		}
	}
	// Only an explicit termination in the SAME market may retire an absent symbol.
	// Missing entries without such evidence stay active and are exposed as unresolved.
	for symbol, old := range locals {
		if _, ok := incoming[symbol]; ok {
			continue
		}
		ev, confirmed := ends[symbol+":"+old.market]
		if !confirmed || (old.listed != nil && ev.Date < *old.listed) {
			if old.ended == nil {
				pending = append(pending, symbol)
			}
			continue
		}
		var later bool
		if e = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM prices WHERE symbol=$1 AND date>=$2::date AND volume>0)`, symbol, ev.Date).Scan(&later); e != nil {
			return e
		}
		if later {
			if old.ended == nil {
				pending = append(pending, symbol)
			}
			continue
		}
		_, e = tx.Exec(ctx, `UPDATE instruments SET delisted_on=$2,updated_at=now() WHERE symbol=$1 AND delisted_on IS DISTINCT FROM $2::date`, symbol, ev.Date)
		if e != nil {
			return e
		}
		if old.ended == nil {
			terminated++
		}
		_, e = tx.Exec(ctx, `INSERT INTO official_listing_state(symbol,checked_on,market,listed_on,delisted_on,evidence) VALUES($1,$2,$3,COALESCE($4::date,'1900-01-01'),$5,$6)
   ON CONFLICT(symbol) DO UPDATE SET checked_on=excluded.checked_on,delisted_on=excluded.delisted_on,evidence=excluded.evidence`, symbol, snapshot.Date, old.market, old.listed, ev.Date, marshal(ev))
		if e != nil {
			return e
		}
		_, e = tx.Exec(ctx, `INSERT INTO instrument_events(symbol,kind,start_date,observed_on,source,source_key,url,reason,evidence)
   VALUES($1,'delisting',$2::date,$3,'official-listings',$1||':end:'||$2::text,$4,$5,$6) ON CONFLICT DO NOTHING`, symbol, ev.Date, snapshot.Date, ev.URL, ev.Reason, marshal(ev))
		if e != nil {
			return e
		}
	}
	sort.Strings(pending)
	summary := map[string]any{"as_of": snapshot.Date, "total": len(verified), "roster_count": len(snapshot.Listings), "added": added, "transferred": transferred, "terminated": terminated, "pending": pending, "pending_count": len(pending), "sources": snapshot.Sources, "automatic": true, "schedule": "每日 06:00（台北時間）；失敗每 30 分鐘重試"}
	_, e = tx.Exec(ctx, `INSERT INTO settings(key,value) VALUES('official_listing_audit',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`, marshal(summary))
	if e != nil {
		return e
	}
	_, e = tx.Exec(ctx, `UPDATE official_listing_runs SET state='completed',error='',finished_at=now(),snapshot=$2,summary=$3 WHERE date=$1`, snapshot.Date, marshal(snapshot), marshal(summary))
	if e != nil {
		return e
	}
	return tx.Commit(ctx)
}
