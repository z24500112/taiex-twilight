package jobs

import (
	"context"
	"testing"
)

// A scheduled MOPS import ran on a Saturday and queued a market cross-check
// for that day. The exchanges have no quotes for a closed day, so the check
// was retried every minute without end.
func TestOfficialCheckSkipsClosedDaysAndFilingImports(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	saturday := Params{End: "2026-12-05"}
	var id int64
	if err := s.DB.QueryRow(ctx, `INSERT INTO jobs(kind,params,state) VALUES('official',$1,'running') RETURNING id`, marshal(saturday)).Scan(&id); err != nil {
		t.Fatal(err)
	}
	// The worker has no official source here: any request would fail.
	if err := w.step(ctx, job{ID: id, Kind: "official", Params: saturday}); err != nil {
		t.Fatal(err)
	}
	var state, message string
	s.DB.QueryRow(ctx, `SELECT state,message FROM jobs WHERE id=$1`, id).Scan(&state, &message)
	if state != "completed" || message != closedOfficialMessage {
		t.Fatal(state, message)
	}

	for _, kind := range []string{"mops-income", "mops-function", "mops-conferences", "mops-insiders", "sync"} {
		p := Params{End: "2026-12-04", Purpose: kind}
		if err := s.DB.QueryRow(ctx, `INSERT INTO jobs(kind,params,state) VALUES($1,$2,'running') RETURNING id`, kind, marshal(p)).Scan(&id); err != nil {
			t.Fatal(err)
		}
		if err := w.finish(ctx, job{ID: id, Kind: kind, Params: p}); err != nil {
			t.Fatal(kind, err)
		}
	}
	var queued int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs WHERE kind='official' AND params->>'end'='2026-12-04'`).Scan(&queued)
	if queued != 1 {
		t.Fatal("only the market import is cross-checked", queued)
	}
}
