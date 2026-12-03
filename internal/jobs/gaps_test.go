package jobs

import (
	"context"
	"encoding/json"
	"testing"
)

func TestOfficialNoTradesRequiresAllEvidenceAndRevokesOnCorrection(t *testing.T) {
	for _, source := range []string{"twse_official", "tpex_official", "tpex_psb_official"} {
		t.Run(source, func(t *testing.T) {
			s := testStore(t)
			ctx := context.Background()
			w := &Worker{S: s}
			seedRefresh(t, s)
			if _, err := s.DB.Exec(ctx, `DELETE FROM broker_daily WHERE symbol='2330' AND date='2026-10-20'`); err != nil {
				t.Fatal(err)
			}
			if _, err := s.DB.Exec(ctx, `UPDATE prices SET volume=0,amount=0,source=$1 WHERE symbol='2330' AND date='2026-10-20'`, source); err != nil {
				t.Fatal(err)
			}
			payload := map[string]any{"stock_id": "2330", "date": "2026-10-20", "成交股數": "0", "成交金額(元)": "0"}
			write := func() {
				t.Helper()
				b, _ := json.Marshal(payload)
				if _, err := s.DB.Exec(ctx, `INSERT INTO raw_data(source,dataset,symbol,date,payload,revision) VALUES($1,'prices','2330','2026-10-20',$2,nextval('data_revision_seq'))
 ON CONFLICT(source,dataset,symbol,date) DO UPDATE SET payload=excluded.payload,revision=excluded.revision`, source, b); err != nil {
					t.Fatal(err)
				}
			}
			check := func(want bool) {
				t.Helper()
				runRefresh(t, w)
				var inferred, metric bool
				if err := s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM effective_broker_daily WHERE symbol='2330' AND date='2026-10-20' AND confirmed_no_trades)`).Scan(&inferred); err != nil {
					t.Fatal(err)
				}
				if err := s.DB.QueryRow(ctx, `SELECT metrics->>'m20' IS NOT NULL FROM signals WHERE symbol='2330' AND date='2026-10-25' ORDER BY revision DESC LIMIT 1`).Scan(&metric); err != nil {
					t.Fatal(err)
				}
				if inferred != want || metric != want {
					t.Fatalf("inference=%v main20=%v want=%v", inferred, metric, want)
				}
			}
			write()
			check(false)
			payload["成交筆數"] = "0"
			write()
			check(true)
			payload["成交筆數"] = "1"
			write()
			check(false)
			payload["成交筆數"] = "0"
			payload["date"] = "2026-10-19"
			write()
			check(false)
			payload["date"] = "2026-10-20"
			write()
			check(true)
			if _, err := s.DB.Exec(ctx, `DELETE FROM raw_data WHERE source=$1 AND symbol='2330' AND date='2026-10-20'`, source); err != nil {
				t.Fatal(err)
			}
			check(false)
		})
	}
}

func TestConfirmedNoTradesRequiresRawEvidenceAndTracksCorrections(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := &Worker{S: s}
	seedRefresh(t, s)
	exec := func(q string) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	exec(`DELETE FROM broker_daily WHERE symbol='2330' AND date='2026-10-20';
 UPDATE prices SET volume=0,amount=0,source='finmind',revision=nextval('data_revision_seq') WHERE symbol='2330' AND date='2026-10-20';`)
	check := func(want bool) {
		t.Helper()
		runRefresh(t, w)
		var inferred, hasMain bool
		if err := s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM effective_broker_daily WHERE symbol='2330' AND date='2026-10-20' AND confirmed_no_trades)`).Scan(&inferred); err != nil {
			t.Fatal(err)
		}
		if err := s.DB.QueryRow(ctx, `SELECT metrics->>'m20' IS NOT NULL FROM signals WHERE symbol='2330' AND date='2026-10-25' ORDER BY revision DESC LIMIT 1`).Scan(&hasMain); err != nil {
			t.Fatal(err)
		}
		if inferred != want || hasMain != want {
			t.Fatalf("inferred=%v main20=%v want=%v", inferred, hasMain, want)
		}
	}
	check(false) // Normalized zero alone must never fill missing broker data.
	exec(`INSERT INTO raw_data(source,dataset,symbol,date,payload,revision) VALUES('finmind','prices','2330','2026-10-20',
 '[{"stock_id":"2330","date":"2026-10-20","Trading_Volume":0,"Trading_money":0}]',nextval('data_revision_seq'));`)
	check(false) // Missing trade count is unknown, not zero.
	exec(`UPDATE raw_data SET payload=jsonb_set(payload,'{0,Trading_turnover}','0'),revision=nextval('data_revision_seq') WHERE symbol='2330';`)
	check(true)
	var n int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM broker_daily WHERE symbol='2330' AND date='2026-10-20'`).Scan(&n)
	if n != 0 {
		t.Fatal("inference must not fabricate a provider row")
	}
	var evidence string
	s.DB.QueryRow(ctx, `SELECT evidence->>'confirmed_no_trade_dates' FROM signals WHERE symbol='2330' AND date='2026-10-25' ORDER BY revision DESC LIMIT 1`).Scan(&evidence)
	if evidence != `["2026-10-20"]` {
		t.Fatal("missing provenance", evidence)
	}
	exec(`UPDATE raw_data SET payload=jsonb_set(payload,'{0,Trading_turnover}','1'),revision=nextval('data_revision_seq') WHERE symbol='2330';`)
	check(false) // A raw-only correction must enqueue and revoke the inference.
	exec(`UPDATE raw_data SET payload=jsonb_set(payload,'{0,Trading_turnover}','0'),revision=nextval('data_revision_seq') WHERE symbol='2330';`)
	check(true)
	exec(`UPDATE prices SET volume=100,revision=nextval('data_revision_seq') WHERE symbol='2330' AND date='2026-10-20';`)
	check(false) // A later canonical price correction must also revoke it.
}

func TestOldDelistingUpdatesExistingButDoesNotImportAncientUniverse(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := &Worker{S: s}
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market) VALUES('1107','old','twse'),('7777','transferred','twse');
 INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES('7777','2026-10-20',100,'twse','finmind',1);`); err != nil {
		t.Fatal(err)
	}
	rows := []map[string]any{
		{"stock_id": "1107", "stock_name": "old", "date": "2010-01-01"},
		{"stock_id": "7777", "stock_name": "transferred", "date": "2026-10-01"},
		{"stock_id": "1111", "stock_name": "unknown-old", "date": "2010-01-01"},
		{"stock_id": "2222", "stock_name": "recent", "date": "2026-10-01"},
	}
	if err := w.saveDelisting(ctx, rows, "2021-01-01"); err != nil {
		t.Fatal(err)
	}
	var count int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM instruments WHERE (symbol='1107' AND delisted_on='2010-01-01') OR (symbol='7777' AND delisted_on IS NULL) OR (symbol='2222' AND delisted_on='2026-10-01')`).Scan(&count)
	if count != 3 {
		t.Fatal("lifecycle metadata incorrect", count)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM instruments WHERE symbol='1111'`).Scan(&count)
	if count != 0 {
		t.Fatal("imported irrelevant ancient symbol")
	}
}
