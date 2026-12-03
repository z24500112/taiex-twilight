package jobs

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5"
)

// Every canonical issuance write goes through this policy. A holding report's
// denominator must never overwrite dated exchange issuance while retaining its
// source label. Emerging/PSB evidence remains gap-only across different sources.
func saveIssuedShares(ctx context.Context, tx pgx.Tx, symbol, date, source string, issued *int64, rev int64) (int, error) {
	switch source {
	case "finmind", "twse_official", "tpex_official", "tpex_emerging_official", "tpex_psb_official":
	default:
		return 0, fmt.Errorf("未定義的發行股數來源")
	}
	if issued == nil || *issued <= 0 {
		return 0, nil
	}
	var changed int
	err := tx.QueryRow(ctx, `WITH previous AS MATERIALIZED (
 SELECT issued,source FROM shares WHERE symbol=$1 AND date=$2::date FOR UPDATE
), saved AS (
 INSERT INTO shares(symbol,date,issued,source,revision)
 SELECT $1,$2::date,$3,$4,$5 FROM (SELECT count(*) FROM previous) fence
 ON CONFLICT(symbol,date) DO UPDATE SET issued=excluded.issued,source=excluded.source,revision=excluded.revision
 WHERE ((shares.source=excluded.source AND excluded.revision>=shares.revision)
 OR (shares.source='finmind' AND excluded.source IN ('twse_official','tpex_official')))
 AND (shares.issued,shares.source,shares.revision) IS DISTINCT FROM (excluded.issued,excluded.source,excluded.revision)
 RETURNING issued,source
) SELECT count(*) FROM saved s WHERE NOT EXISTS (
 SELECT 1 FROM previous p WHERE (p.issued,p.source)=(s.issued,s.source)
)`, symbol, date, issued, source, rev).Scan(&changed)
	// Newer unchanged evidence advances the revision fence, but does not enqueue
	// another calculation just because the same denominator was downloaded again.
	return changed, err
}
