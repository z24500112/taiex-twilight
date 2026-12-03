package jobs

import (
	"context"
	"fmt"
	"testing"
)

func TestAllIssuanceWritersShareSourcePolicy(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	for idx, source := range []string{"twse_official", "tpex_official", "tpex_emerging_official", "tpex_psb_official"} {
		for _, officialFirst := range []bool{true, false} {
			symbol := fmt.Sprintf("%d%d", 980+idx, map[bool]int{true: 1, false: 2}[officialFirst])
			if _, e := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market) VALUES($1,'來源順序測試','twse')`, symbol); e != nil {
				t.Fatal(e)
			}
			tx, e := s.DB.Begin(ctx)
			if e != nil {
				t.Fatal(e)
			}
			put := func(src string, n, rev int64) {
				t.Helper()
				if _, e := saveIssuedShares(ctx, tx, symbol, "2026-11-10", src, &n, rev); e != nil {
					t.Fatal(e)
				}
			}
			if officialFirst {
				put(source, 2000000, 20)
				put("finmind", 1000000, 30)
			} else {
				put("finmind", 1000000, 10)
				put(source, 2000000, 20)
			}
			want, owner := int64(2000000), source
			if !officialFirst && (source == "tpex_emerging_official" || source == "tpex_psb_official") {
				want, owner = 1000000, "finmind"
			}
			var actual int64
			var src string
			if e = tx.QueryRow(ctx, `SELECT issued,source FROM shares WHERE symbol=$1`, symbol).Scan(&actual, &src); e != nil || actual != want || src != owner {
				t.Fatal(symbol, actual, src, e)
			}
			put(owner, want+123, 50)
			if _, e = tx.Exec(ctx, `DELETE FROM analysis_refresh WHERE symbol=$1`, symbol); e != nil {
				t.Fatal(e)
			}
			put(owner, want+123, 55) // unchanged newer evidence still advances the revision fence
			put(owner, want-88, 52)
			var queued int
			if e = tx.QueryRow(ctx, `SELECT count(*) FROM analysis_refresh WHERE symbol=$1`, symbol).Scan(&queued); e != nil || queued != 0 {
				t.Fatal("unchanged or stale denominator requested recalculation", queued, e)
			}
			put(owner, want-99, 40) // stale same-source write cannot revert the revision
			zero := int64(0)
			if _, e = saveIssuedShares(ctx, tx, symbol, "2026-11-10", owner, &zero, 60); e != nil {
				t.Fatal(e)
			}
			if e = tx.QueryRow(ctx, `SELECT issued FROM shares WHERE symbol=$1`, symbol).Scan(&actual); e != nil || actual != want+123 {
				t.Fatal("stale/invalid overwrite", symbol, actual, e)
			}
			old := int64(750000)
			if _, e = saveIssuedShares(ctx, tx, symbol, "2025-01-02", owner, &old, 70); e != nil {
				t.Fatal(e)
			}
			if e = tx.Commit(ctx); e != nil {
				t.Fatal(e)
			}
		}
	}
}

func TestOfficialDenominatorDoesNotFlapWithShareholdingRefresh(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market) VALUES('3324','雙鴻','tpex')`)
	for _, date := range []string{"2026-11-09", "2026-11-10"} {
		row := []map[string]any{{"date": date, "NumberOfSharesIssued": 93076837.0}}
		if e := w.saveDataset(ctx, "3324", "shares", row); e != nil {
			t.Fatal(e)
		}
		if _, e := w.saveOfficial(ctx, "tpex", date, "shares", []map[string]any{{"stock_id": "3324", "發行股數": 93661403.0}}); e != nil {
			t.Fatal(e)
		}
		if e := w.saveDataset(ctx, "3324", "shares", row); e != nil {
			t.Fatal(e)
		}
		var n int64
		var source string
		if e := s.DB.QueryRow(ctx, "SELECT issued,source FROM shares WHERE symbol='3324' AND date=$1", date).Scan(&n, &source); e != nil || n != 93661403 || source != "tpex_official" {
			t.Fatal(n, source, e)
		}
	}
}
