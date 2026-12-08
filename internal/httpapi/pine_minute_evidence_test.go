package httpapi

import (
	"context"
	"encoding/json"
	"testing"
)

const pineMinuteEvidenceFixture = "pine-site-taiwan-minute-reconciliation-20261202"

func seedPineVolumeEvidence(t *testing.T, f *recoveryFixture) string {
	t.Helper()
	var source map[string]json.RawMessage
	digest := decodePineMinuteSnapshot(t, pineMinuteEvidenceFixture+"-inputs.json.gz", &source)
	f.sql(t, "CREATE TABLE pine_evidence_samples PARTITION OF sampled_minutes DEFAULT")
	// All identifiers come from this list. Keep revisions, session, timestamps
	// and cumulative totals from the independent site snapshot in the same row.
	for _, entry := range [][2]string{
		{"instruments", "references"}, {"market_periods", "market_periods"}, {"calendar", "calendar"},
		{"market_calendar", "sessions"}, {"market_holidays", "holidays"}, {"prices", "prices"},
		{"instrument_events", "events"}, {"dataset_records", "records"},
		{"pine_data_series", "split_series"}, {"pine_observations", "split_observations"},
		{"official_minute_days", "official_days"}, {"official_minutes", "official"}, {"sampled_minutes", "sampled"},
		{"finmind_minute_ticks", "tapes"},
	} {
		table, members := entry[0], source[entry[1]]
		if members == nil {
			t.Fatalf("missing inputs for %s", table)
		}
		f.sql(t, "INSERT INTO "+table+" SELECT * FROM jsonb_populate_recordset(NULL::"+table+",$1)", members)
	}
	f.sql(t, `INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows)
		SELECT symbol,dataset,start_date,end_date,source,status,rows FROM jsonb_populate_recordset(NULL::coverage,$1)`, source["coverage"])
	return digest
}

func pineVolumeEvidenceResponses(t *testing.T, f *recoveryFixture, digest string) []byte {
	t.Helper()
	const end = "2026-12-02"
	responses := map[string]any{}
	get := func(path string) map[string]any {
		status, payload := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if status != 200 {
			t.Fatalf("%s: status %d, %v", path, status, payload["error"])
		}
		responses[path] = payload
		return payload
	}
	get("/pine-calendar?from=2026-01-01&to=2026-12-31")
	for _, stock := range []struct{ symbol, venue string }{{"2330", "TWSE"}, {"0050", "TWSE"}, {"6488", "TPEX"}} {
		code := stock.symbol
		instrument := get("/instruments/" + code + "?date=" + end)
		prices := get("/prices/" + code + "?history=all&end=" + end + "&volume_basis=twse_non_block")
		from := map[string]bool{prices["available_from"].(string): true}
		if code != "2330" {
			for _, interval := range []int{1, 5, 10, 15, 30, 60} {
				path := pineContinuousMinuteURL(code, end, interval)
				bars := pineMinuteEndpoint(t, f, code, end, interval)
				responses[path] = map[string]any{"items": bars}
				from[bars[0].(map[string]any)["date"].(string)] = true
			}
		}
		split := instrument["pine_split_history"] == true
		if split && code == "2330" {
			// The capture predates the 2009 free-share distribution registered
			// on 2026-12-09 (pine_share_dividends.json), which gives 2330 a split
			// history. Its adjustment windows from 2026 are empty: compare the
			// answers as they were captured.
			for date := range from {
				path := "/pine-adjustments/" + stock.venue + "%3A" + code + "?mode=default&from=" + date + "&end=" + end
				if items := get(path)["items"].([]any); len(items) != 0 {
					t.Fatal(path, items)
				}
				delete(responses, path)
			}
			instrument["pine_split_history"], split = false, false
		}
		if split {
			for date := range from {
				get("/pine-adjustments/" + stock.venue + "%3A" + code + "?mode=default&from=" + date + "&end=" + end)
			}
		}
	}
	horizons, err := f.app.S.JSON(context.Background(), `SELECT jsonb_build_object('symbol',symbol,'date',date,
		'until',stock_continuous_verified_until(symbol,date)) FROM official_minute_days ORDER BY symbol,date`)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(map[string]any{"cutoff": end, "input_sha256": digest, "responses": responses, "verifiedUntil": horizons})
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestPineMinuteVolumeEvidence(t *testing.T) {
	f := recoverySetup(t)
	digest := seedPineVolumeEvidence(t, f)
	requirePineMinuteResponses(t, "pine-site-taiwan-trade-minutes-20261203-exchange", pineVolumeEvidenceResponses(t, f, digest))
}

func TestPineMinuteVolumeEvidenceTracksFileRevision(t *testing.T) {
	f := recoverySetup(t)
	seedPineVolumeEvidence(t, f)
	const day = "2026-11-16"
	check := func(want string) {
		t.Helper()
		var actual string
		err := f.app.S.DB.QueryRow(context.Background(), `SELECT coalesce(to_char(
			stock_continuous_verified_until('6488',$1) AT TIME ZONE 'Asia/Taipei','HH24:MI'),'')`, day).Scan(&actual)
		if err != nil || actual != want {
			t.Fatalf("verified through %q, want %q: %v", actual, want, err)
		}
	}
	check("13:07")
	if mismatches := f.count(t, `WITH bounds AS MATERIALIZED (SELECT stock_continuous_verified_until('6488',$1) AS cutoff)
		SELECT count(*) FROM bounds,generate_series(
		'2026-11-16 09:01+08'::timestamptz,'2026-11-16 13:25+08'::timestamptz,interval '1 minute') g(t)
		WHERE stock_gap_volume_verified('6488',$1,'regular',g.t)
		IS DISTINCT FROM (g.t <= bounds.cutoff)`, day); mismatches != 0 {
		t.Fatal("partial-day result disagrees with independently checked gap ends", mismatches)
	}
	f.sql(t, `INSERT INTO finmind_minute_ticks(symbol,physical_date,contract,trading_date,session,volumes)
		VALUES('6488',$1,'',$1,'regular','{"202611160900":1}')`, day)
	check("")
	f.sql(t, `UPDATE finmind_minute_ticks SET volumes=(SELECT jsonb_object_agg(
		to_char(minute AT TIME ZONE 'Asia/Taipei','YYYYMMDDHH24MI'),volume)
		FROM official_minutes WHERE symbol='6488' AND date=$1 AND session='regular')
		WHERE symbol='6488' AND trading_date=$1`, day)
	check("13:25")
	f.sql(t, "UPDATE official_minute_days SET revision=revision+1 WHERE symbol='6488' AND date=$1", day)
	check("")
	f.sql(t, "UPDATE official_minutes SET revision=revision+1 WHERE symbol='6488' AND date=$1", day)
	check("13:25")
	f.sql(t, "UPDATE official_minute_days SET row_count=row_count+1 WHERE symbol='6488' AND date=$1", day)
	check("")
}
