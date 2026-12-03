package httpapi

import (
	"bytes"
	"encoding/json"
	"testing"
	"time"
)

const quoteTableMarket = "pine-site-taiwan-table-cells-20261202"

func seedQuoteTableMinutes(t *testing.T, f *recoveryFixture, extra map[string]json.RawMessage) {
	t.Helper()
	for _, item := range [][2]string{
		{"official_minute_days", "official_days"}, {"official_minutes", "official"},
		{"sampled_minutes", "sampled"}, {"finmind_minute_ticks", "tapes"},
	} {
		if extra[item[1]] == nil {
			t.Fatal("missing independent site rows for", item[0])
		}
		f.sql(t, "INSERT INTO "+item[0]+" SELECT * FROM jsonb_populate_recordset(NULL::"+item[0]+",$1)", extra[item[1]])
	}
}

func pineQuoteTableResponses(t *testing.T) []byte {
	t.Helper()
	f := recoverySetup(t)
	base := seedPineVolumeEvidence(t, f)
	var extra map[string]json.RawMessage
	digest := decodePineMinuteSnapshot(t, quoteTableMarket+"-inputs.json.gz", &extra)
	for _, item := range [][2]string{
		{"prices", "prices"}, {"dataset_records", "records"}, {"calendar", "calendar"},
		{"market_calendar", "sessions"}, {"market_holidays", "holidays"}, {"instrument_events", "events"},
	} {
		if extra[item[1]] == nil {
			t.Fatal("missing independent site rows for", item[0])
		}
		f.sql(t, "INSERT INTO "+item[0]+" SELECT * FROM jsonb_populate_recordset(NULL::"+item[0]+",$1)", extra[item[1]])
	}
	seedQuoteTableMinutes(t, f, extra)
	f.sql(t, `INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows)
		SELECT symbol,dataset,start_date,end_date,source,status,rows FROM jsonb_populate_recordset(NULL::coverage,$1)`, extra["coverage"])

	responses := map[string]any{}
	get := func(path string) map[string]any {
		if result, ok := responses[path]; ok {
			return result.(map[string]any)
		}
		status, body := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if status != 200 {
			t.Fatalf("%s: HTTP %d", path, status)
		}
		responses[path] = body
		return body
	}
	const end = "2026-12-02"
	for _, code := range []string{"2330", "0050", "6488"} {
		prices := get("/prices/" + code + "?history=all&end=" + end + "&volume_basis=twse_non_block")
		first := prices["available_from"].(string)
		from, err := time.Parse(time.DateOnly, first)
		if err != nil {
			t.Fatal(err)
		}
		get("/pine-calendar?history=all&from=" + from.AddDate(0, 0, -7).Format(time.DateOnly) + "&to=2026-12-06")
		get("/pine-calendar?history=all&from=" + from.AddDate(0, 0, -31).Format(time.DateOnly) + "&to=2026-12-31")
		if code == "0050" {
			get("/pine-adjustments/TWSE%3A0050?mode=default&from=" + first + "&end=" + end)
		}
	}
	for _, interval := range []int{1, 5, 10, 15, 30, 60} {
		rows := pineMinuteEndpoint(t, f, "2330", end, interval)
		responses[pineContinuousMinuteURL("2330", end, interval)] = map[string]any{"items": rows}
	}
	body, err := json.Marshal(map[string]any{"through": end, "base_sha256": base, "input_sha256": digest, "responses": responses})
	if err != nil {
		t.Fatal(err)
	}
	return body
}

func TestPineQuoteTableMarketData(t *testing.T) {
	var stored json.RawMessage
	decodePineMinuteSnapshot(t, quoteTableMarket+"-api.json.gz", &stored)
	if !bytes.Equal(pineQuoteTableResponses(t), stored) {
		t.Fatal("stock quote table inputs differ from the stored HTTP responses")
	}
}
