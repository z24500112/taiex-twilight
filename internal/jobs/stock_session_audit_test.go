package jobs

import (
	"context"
	"testing"
	"time"
)

// After the session every listed and OTC stock is audited, not only tracked
// ones: unsampled starts, ends, middles and whole days, and minutes whose
// volume the snapshots could not split, become gaps, and the stocks missing
// any share one recovery job for the day. A stock sampled without trading
// is not audited.
func TestStockSessionAuditCoversTheWholeMarket(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	_, e := s.DB.Exec(ctx, `CREATE TABLE audit_samples PARTITION OF sampled_minutes DEFAULT;
 INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','open unknown','twse','stock'),('2317','gaps','twse','stock'),
 ('3324','unsampled','tpex','stock'),('6488','complete','tpex','stock'),('0050','complete etf','twse','etf'),('7777','emerging','emerging','stock'),
 ('9999','did not trade','twse','stock');
 INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES('3324','2026-12-07',5000,'tpex','official',1),('9999','2026-12-07',0,'twse','official',1);
 INSERT INTO sampled_minutes(date,symbol,minute,session,open,high,low,close,volume,last_total,first_at,last_at)
 SELECT '2026-12-07',s.symbol,t,'regular',100,100,100,100,CASE WHEN s.symbol='9999' THEN 0 ELSE 1000 END,
 CASE WHEN s.symbol='9999' THEN 0 ELSE 1000 END,t,t FROM (VALUES('2330'),('2317'),('6488'),('0050'),('7777'),('9999')) s(symbol)
 CROSS JOIN generate_series('2026-12-07 09:00+08'::timestamptz,'2026-12-07 13:24+08','1 minute') t
 WHERE NOT (s.symbol='2317' AND (t>='2026-12-07 10:00+08' AND t<'2026-12-07 10:05+08' OR t>'2026-12-07 13:00+08'));
 UPDATE sampled_minutes SET volume=NULL,missing=true WHERE symbol IN ('2330','7777') AND minute='2026-12-07 09:00+08';`)
	if e != nil {
		t.Fatal(e)
	}
	at := func(s string) time.Time { v, _ := time.Parse(time.RFC3339, s); return v }
	// The session is still being written until 15:10.
	if e = s.AuditStockSessions(ctx, at("2026-12-07T15:00:00+08:00")); e != nil {
		t.Fatal(e)
	}
	var n int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM intraday_recovery`).Scan(&n)
	if n != 0 {
		t.Fatal("audited a session still being written", n)
	}
	if e = s.AuditStockSessions(ctx, at("2026-12-07T15:20:00+08:00")); e != nil {
		t.Fatal(e)
	}
	got, e := s.JSON(ctx, `SELECT jsonb_build_object('gap',symbol||' '||to_char(gap_start AT TIME ZONE 'Asia/Taipei','HH24:MI')||'-'||to_char(gap_end AT TIME ZONE 'Asia/Taipei','HH24:MI'))
 FROM intraday_recovery WHERE kind='stock' AND dataset='TaiwanStockKBar' AND trading_date='2026-12-07' ORDER BY symbol,gap_start`)
	if e != nil {
		t.Fatal(e)
	}
	want := []string{"2317 10:00-10:05", "2317 13:01-13:25", "2330 09:00-09:01", "3324 09:00-13:25"}
	if len(got) != len(want) {
		t.Fatal("gaps", got)
	}
	for i, row := range got {
		if row["gap"] != want[i] {
			t.Fatal("gaps", got)
		}
	}
	// Auditing again changes nothing.
	if e = s.AuditStockSessions(ctx, at("2026-12-07T15:30:00+08:00")); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM intraday_recovery`).Scan(&n)
	if n != 4 {
		t.Fatal("audit repeated", n)
	}
	// A stock with no daily volume traded in no minute, and neither did one
	// whose daily prices are 0 while only odd lots traded.
	if _, e = s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('8888','odd lots','tpex','stock');
 INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision) VALUES('8888','2026-12-07',0,0,0,0,612,9000,'tpex','official',1);
 INSERT INTO intraday_recovery(kind,symbol,contract,session,trading_date,query_date,dataset,gap_start,gap_end,due_at)
 VALUES('stock','9999','','regular','2026-12-07','2026-12-07','TaiwanStockKBar','2026-12-07 09:00+08','2026-12-07 09:01+08','2026-12-07 16:00+08'),
 ('stock','8888','','regular','2026-12-07','2026-12-07','TaiwanStockKBar','2026-12-07 09:00+08','2026-12-07 13:25+08','2026-12-07 16:00+08')`); e != nil {
		t.Fatal(e)
	}
	if e = s.RefreshRecoveries(ctx, at("2026-12-07T17:00:00+08:00")); e != nil {
		t.Fatal(e)
	}
	var state string
	s.DB.QueryRow(ctx, `SELECT state FROM intraday_recovery WHERE symbol='9999'`).Scan(&state)
	if state != "no_trades" {
		t.Fatal("zero daily volume left a gap open", state)
	}
	s.DB.QueryRow(ctx, `SELECT state FROM intraday_recovery WHERE symbol='8888'`).Scan(&state)
	if state != "no_trades" {
		t.Fatal("an odd-lot-only day left a gap open", state)
	}
	w := Worker{S: s}
	if e = w.scheduleMinuteCorrections(ctx, "2026-12-07"); e != nil {
		t.Fatal(e)
	}
	var jobs int
	var purpose, symbols string
	s.DB.QueryRow(ctx, `SELECT count(*),min(params->>'purpose'),min((params->'symbols')::text) FROM jobs WHERE kind='datasets'`).Scan(&jobs, &purpose, &symbols)
	if jobs != 1 || purpose != "intraday-recovery-audit" || symbols != `["2317", "2330", "3324"]` {
		t.Fatal("recovery job", jobs, purpose, symbols)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM intraday_recovery WHERE job_id IS NULL AND state<>'no_trades'`).Scan(&n)
	if n != 0 {
		t.Fatal("unlinked gaps", n)
	}
	if e = w.scheduleMinuteCorrections(ctx, "2026-12-07"); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs WHERE kind='datasets'`).Scan(&jobs)
	if jobs != 1 {
		t.Fatal("recovery job repeated", jobs)
	}
}
