package marketdata

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"
	"twstock/internal/security"
)

func TestNightGapWaitsForTradingDatePublication(t *testing.T) {
	c := testCalendar()
	date := "2026-11-17"
	bars := []Bar{}
	// All already-published parts of this physical date, but not tonight's
	// 15:00-24:00 session belonging to tomorrow's trading date.
	for m := 0; m < 1440; m++ {
		at := Day(date).Add(time.Duration(m) * time.Minute)
		trade, session, _, end, ok := c.ContractSession(at, "TX", "202611")
		if !ok || !at.Before(end) || trade != "2026-11-17" {
			continue
		}
		bars = append(bars, Bar{Contract: "202611", Date: trade, Session: session, Start: at})
	}
	missing, due := minuteGaps("TX", date, bars, c, stamp("2026-11-18", "08:00"))
	if len(missing) != 0 || !due.Equal(stamp("2026-11-18", "16:40")) {
		t.Fatal("unpublished night failed", len(missing), due)
	}
	missing, due = minuteGaps("TX", date, bars, c, stamp("2026-11-18", "16:40"))
	if len(missing) != 540 || !due.IsZero() {
		t.Fatal("published missing session was hidden", len(missing), due)
	}
	// Friday night follows the next trading day, not Saturday's calendar date.
	_, due = minuteGaps("TX", "2026-11-13", bars, c, stamp("2026-11-14", "08:00"))
	if !due.Equal(stamp("2026-11-16", "16:40")) {
		t.Fatal("weekend publication", due)
	}
}

func TestEmptyPublicationKeepsRetryingButMalformedStillFails(t *testing.T) {
	for _, tc := range []struct{ name, body, state, retry string }{
		{"empty", `{"status":200,"msg":"success","data":[]}`, "pending", "source_missing"},
		{"malformed", `{"status":200,"msg":"success","data":[{"unexpected":"payload"}]}`, "failed", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := testStore(t)
			ctx := context.Background()
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			t.Setenv("FINMIND_BASE_URL", srv.URL+"/api/v4/data")
			v, e := security.OpenVault(filepath.Join(t.TempDir(), "key"))
			if e != nil {
				t.Fatal(e)
			}
			enc, _ := v.Encrypt("test-token")
			if _, e = s.DB.Exec(ctx, `UPDATE providers SET enabled=true,sponsor_verified=true,encrypted_token=$1,requests_per_hour=6000,official_limit=6000`, enc); e != nil {
				t.Fatal(e)
			}
			_, e = s.DB.Exec(ctx, `INSERT INTO market_calendar(date,is_open,source) VALUES('2026-11-17',true,'fixture');
 INSERT INTO jobs(id,kind,state) VALUES(1,'market_data','queued');
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,attempts) VALUES(1,'TAIEX','taiex_minute','2026-11-17','2026-11-17',2)`)
			if e != nil {
				t.Fatal(e)
			}
			w := Worker{S: s, Vault: v}
			task, e := w.claim(ctx)
			if e != nil {
				t.Fatal(e)
			}
			w.process(ctx, task)
			var state, retry string
			var next time.Time
			var history int
			if e = s.DB.QueryRow(ctx, `SELECT state,retry_kind,next_run FROM job_items WHERE id=$1`, task.ID).Scan(&state, &retry, &next); e != nil {
				t.Fatal(e)
			}
			if state != tc.state || retry != tc.retry {
				t.Fatal(state, retry)
			}
			if retry != "" && (time.Until(next) < 23*time.Hour || time.Until(next) > 25*time.Hour) {
				t.Fatal("third attempt must back off", next)
			}
			s.DB.QueryRow(ctx, `SELECT count(*) FROM job_attempt_history WHERE item_id=$1`, task.ID).Scan(&history)
			if history != 1 {
				t.Fatal("missing failure evidence", history)
			}
		})
	}
}

func TestOnlyRecoveredQualitySourcesResolveHistoricalErrors(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	_, e := s.DB.Exec(ctx, `INSERT INTO jobs(id,kind,state,updated_at,report) VALUES
 (1,'quality_audit','completed_with_errors',now()-interval '1 day','{"sources":{"tpex":"offline","twse":"offline"}}'),
 (2,'quality_audit','completed_with_errors',now()-interval '1 day','{"other_error":"unknown"}');
 INSERT INTO quality_sources(id,last_success,error) VALUES('tpex',now(),''),('twse',now()-interval '2 days','offline')`)
	if e != nil {
		t.Fatal(e)
	}
	assertResolved := func(want int) {
		t.Helper()
		if e = s.ResolveSourceFailures(ctx); e != nil {
			t.Fatal(e)
		}
		var n int
		s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs WHERE resolved_at IS NOT NULL`).Scan(&n)
		if n != want {
			t.Fatal(n, want)
		}
	}
	assertResolved(0)
	s.DB.Exec(ctx, `UPDATE quality_sources SET last_success=now(),error='' WHERE id='twse'`)
	assertResolved(1)
	assertResolved(1)
	var original string
	s.DB.QueryRow(ctx, `SELECT report->'sources'->>'tpex' FROM jobs WHERE id=1`).Scan(&original)
	if original != "offline" {
		t.Fatal("original evidence overwritten", original)
	}
}

func TestSparseFutureSessionNeedsIndependentVolumeAndReopens(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	now := stamp("2026-11-17", "18:00")
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		t.Fatal(e)
	}
	for _, clock := range []string{"09:00:00", "10:00:00"} {
		b := makeBar("2026-11-17 "+clock, 100, 2)
		b.Contract = "202701"
		if e = SaveBar(ctx, tx, b, "1"); e != nil {
			t.Fatal(e)
		}
	}
	d := makeBar("2026-11-17 08:45:00", 100, 4)
	d.Contract = "202701"
	if e = SaveBar(ctx, tx, d, "day"); e != nil {
		t.Fatal(e)
	}
	if e = tx.Commit(ctx); e != nil {
		t.Fatal(e)
	}
	_, e = s.DB.Exec(ctx, `INSERT INTO intraday_recovery(kind,symbol,contract,session,trading_date,query_date,dataset,gap_start,gap_end,due_at)
 VALUES('market','TX','202701','day','2026-11-17','2026-11-17','future_minute','2026-11-17 09:01+08','2026-11-17 10:00+08','2026-11-17 16:40+08')`)
	if e != nil {
		t.Fatal(e)
	}
	if e = s.RefreshRecoveries(ctx, now); e != nil {
		t.Fatal(e)
	}
	var state string
	s.DB.QueryRow(ctx, `SELECT state FROM intraday_recovery`).Scan(&state)
	if state != "no_trades" {
		t.Fatal("verified sparse far month remains an error", state)
	}
	s.DB.Exec(ctx, `UPDATE market_bars SET payload=jsonb_set(payload,'{volume}','3') WHERE resolution='day'`)
	if e = s.RefreshRecoveries(ctx, now); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, `SELECT state FROM intraday_recovery`).Scan(&state)
	if state != "source_missing" {
		t.Fatal("volume revision did not reopen", state)
	}
}
