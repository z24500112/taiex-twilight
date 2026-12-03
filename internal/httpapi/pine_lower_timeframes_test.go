package httpapi

import (
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"slices"
	"testing"
	"time"

	"twstock/internal/realtime"
)

type pineMinuteSnapshot struct {
	From, Cutoff                            string
	References, Calendar, Official, Sampled json.RawMessage
	OfficialDays                            json.RawMessage `json:"official_days"`
	MarketPeriods                           json.RawMessage `json:"market_periods"`
}

func loadPineMinuteSnapshot(t *testing.T, name string) (pineMinuteSnapshot, string) {
	t.Helper()
	var snapshot pineMinuteSnapshot
	digest := decodePineMinuteSnapshot(t, name, &snapshot)
	return snapshot, digest
}

func decodePineMinuteSnapshot(t *testing.T, name string, target any) string {
	t.Helper()
	file, err := os.Open("../../testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	digest := sha256.New()
	reader, err := gzip.NewReader(io.TeeReader(file, digest))
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	if err := json.NewDecoder(reader).Decode(target); err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(io.Discard, reader); err != nil {
		t.Fatal(err)
	}
	return fmt.Sprintf("%x", digest.Sum(nil))
}

func seedPineMinuteSnapshot(t *testing.T, f *recoveryFixture, snapshot pineMinuteSnapshot) {
	t.Helper()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind)
		SELECT symbol,name,market,kind FROM jsonb_to_recordset($1) AS r(symbol text,name text,market text,kind text)`, snapshot.References)
	if len(snapshot.MarketPeriods) > 0 {
		f.sql(t, `INSERT INTO market_periods(symbol,market,from_date,to_date,source)
			SELECT symbol,market,from_date,to_date,source FROM jsonb_to_recordset($1)
			AS r(symbol text,market text,from_date date,to_date date,source text)`, snapshot.MarketPeriods)
	}
	f.sql(t, `INSERT INTO calendar(date,market,is_open,source)
		SELECT date,market,is_open,'site-snapshot' FROM jsonb_to_recordset($1) AS r(date date,market text,is_open boolean)
		ON CONFLICT(date,market) DO UPDATE SET is_open=excluded.is_open`, snapshot.Calendar)
	f.sql(t, `INSERT INTO official_minute_days(symbol,date,row_count,revision,fetched_at)
		SELECT symbol,date,row_count,revision,fetched_at FROM jsonb_to_recordset($1)
		AS r(symbol text,date date,row_count int,revision bigint,fetched_at timestamptz)`, snapshot.OfficialDays)
	f.sql(t, `INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision,fetched_at)
		SELECT symbol,date,minute,session,open,high,low,close,volume,revision,fetched_at FROM jsonb_to_recordset($1)
		AS r(symbol text,date date,minute timestamptz,session text,open numeric,high numeric,low numeric,close numeric,volume bigint,revision bigint,fetched_at timestamptz)`, snapshot.Official)
	f.sql(t, `CREATE TABLE pine_minute_snapshot_samples PARTITION OF sampled_minutes DEFAULT`)
	f.sql(t, `INSERT INTO sampled_minutes(date,symbol,minute,session,open,high,low,close,volume,average,first_at,last_at,observations,missing,revision)
		SELECT date,symbol,minute,session,open,high,low,close,volume,average,first_at,last_at,observations,missing,revision FROM jsonb_to_recordset($1)
		AS r(date date,symbol text,minute timestamptz,session text,open numeric,high numeric,low numeric,close numeric,volume bigint,average numeric,
		first_at timestamptz,last_at timestamptz,observations int,missing boolean,revision bigint)`, snapshot.Sampled)
}

func pineMinuteEndpoint(t *testing.T, f *recoveryFixture, symbol, date string, interval int) []any {
	t.Helper()
	url := pineContinuousMinuteURL(symbol, date, interval)
	status, response := otpHTTP(t, f.client, f.srv.URL, "GET", url, nil)
	rows, ok := response["items"].([]any)
	if status != 200 || !ok || len(rows) < 10 || response["volume_unit"] != "shares" {
		t.Fatalf("%s: status %d, expected historical minute rows", url, status)
	}
	return rows
}

func pineContinuousMinuteURL(symbol, date string, interval int) string {
	return fmt.Sprintf("/realtime/candles/%s?date=%s&interval=%d&include_closing_auction=false", symbol, date, interval)
}

func TestPineDrawingChartMinutes(t *testing.T) {
	checkPineMinuteResponses(t, "pine-site-taiwan-drawing-arrays-20261128")
}

func TestPineVolumeIndicatorMinutes(t *testing.T) {
	checkPineMinuteResponses(t, "pine-site-taiwan-volume-indicators-20261128")
}

func checkPineMinuteResponses(t *testing.T, prefix string) {
	t.Helper()
	snapshot, snapshotHash := loadPineMinuteSnapshot(t, prefix+"-minutes.json.gz")
	f := recoverySetup(t)
	seedPineMinuteSnapshot(t, f, snapshot)
	series := map[int][]any{}
	for _, minutes := range []int{1, 5, 10, 15, 30, 60} {
		series[minutes] = pineMinuteEndpoint(t, f, "2330", snapshot.Cutoff, minutes)
	}
	receipt := struct {
		InputSHA256 string        `json:"input_sha256"`
		Cutoff      string        `json:"cutoff"`
		Minutes     map[int][]any `json:"minutes"`
	}{snapshotHash, snapshot.Cutoff, series}
	data, err := json.Marshal(receipt)
	if err != nil {
		t.Fatal(err)
	}
	requirePineMinuteResponses(t, prefix, data)
}

func pineMomentumMinuteResponses(t *testing.T) []byte {
	t.Helper()
	snapshot, hash := loadPineMinuteSnapshot(t, "pine-site-taiwan-momentum-20261129-minutes.json.gz")
	f := recoverySetup(t)
	seedPineMinuteSnapshot(t, f, snapshot)
	series := make(map[string]map[int][]any)
	for _, symbol := range []string{"0050", "6488"} {
		series[symbol] = make(map[int][]any)
		for _, minutes := range []int{1, 5, 10, 15, 30, 60} {
			series[symbol][minutes] = pineMinuteEndpoint(t, f, symbol, snapshot.Cutoff, minutes)
		}
	}
	from := series["0050"][1][0].(map[string]any)["date"].(string)
	adjustmentPath := "/pine-adjustments/TWSE%3A0050?mode=default&from=" + from + "&end=" + snapshot.Cutoff
	status, adjustments := otpHTTP(t, f.client, f.srv.URL, "GET", adjustmentPath, nil)
	if status != 200 {
		t.Fatalf("%s: status %d", adjustmentPath, status)
	}
	data, err := json.Marshal(struct {
		InputSHA256 string                    `json:"input_sha256"`
		Cutoff      string                    `json:"cutoff"`
		Minutes     map[string]map[int][]any  `json:"minutes"`
		Adjustments map[string]map[string]any `json:"adjustments"`
	}{hash, snapshot.Cutoff, series, map[string]map[string]any{adjustmentPath: adjustments}})
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestPineMomentumMinutes(t *testing.T) {
	requirePineMinuteResponses(t, "pine-site-taiwan-trade-minutes-20261203-momentum", pineMomentumMinuteResponses(t))
}

func requirePineMinuteResponses(t *testing.T, prefix string, data []byte) {
	t.Helper()
	file, err := os.Open("../../testdata/" + prefix + "-api.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	reader, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	expected, err := io.ReadAll(reader)
	if err != nil || !slices.Equal(data, expected) {
		t.Fatalf("regular-session candle responses differ from %s: %v", prefix, err)
	}
}

// Capture the normal authenticated endpoint with the read-only source snapshot
// loaded into the isolated test schema. The browser replay consumes its rows.
func TestPineTaiwanLowerTimeframeInputs(t *testing.T) {
	snapshot, digest := loadPineMinuteSnapshot(t, "pine-site-taiwan-lower-timeframes-20261124.json.gz")
	if snapshot.From != "2026-11-09" || snapshot.Cutoff != "2026-11-24" {
		t.Fatal("unexpected minute snapshot window")
	}
	f := recoverySetup(t)
	seedPineMinuteSnapshot(t, f, snapshot)
	halted := []string{"2026-11-11", "2026-11-12", "2026-11-13", "2026-11-16"}
	for _, symbol := range []string{"2330", "3321", "00662"} {
		for _, interval := range []int{1, 5, 10, 15, 30, 60} {
			rows := pineMinuteEndpoint(t, f, symbol, snapshot.Cutoff, interval)
			for _, value := range rows {
				row := value.(map[string]any)
				if row["session"] != "regular" {
					continue
				}
				date := row["date"].(string)
				end, err := time.Parse(time.RFC3339Nano, row["end"].(string))
				if err != nil || end.In(realtime.Taipei).Format("15:04") > "13:25" || row["forming"] != false {
					t.Fatalf("unexpected confirmed regular-session candle: %v", row)
				}
				if symbol == "2330" && row["source"] != "official" {
					t.Fatalf("sampled row replaced an official trading day: %v", row)
				}
				if symbol == "00662" && slices.Contains(halted, date) {
					t.Fatalf("candle during suspension: %v", row)
				}
			}
			blob, err := json.Marshal(rows)
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("PINE_LOWER_TIMEFRAME_API %s %d %s", symbol, interval, blob)
		}
	}
	t.Logf("PINE_LOWER_TIMEFRAME_INPUT %s", digest)
}

func TestPineTaiwanHourInputs(t *testing.T) {
	snapshot, digest := loadPineMinuteSnapshot(t, "pine-site-taiwan-hour-data-20261125.json.gz")
	if snapshot.From != "2026-11-05" || snapshot.Cutoff != "2026-11-25" {
		t.Fatal("unexpected hourly source window")
	}
	f := recoverySetup(t)
	seedPineMinuteSnapshot(t, f, snapshot)
	for _, input := range []struct{ symbol, source string }{{"2330", "official"}, {"00981A", "sampled"}} {
		for _, interval := range []int{1, 60} {
			rows := pineMinuteEndpoint(t, f, input.symbol, snapshot.Cutoff, interval)
			for _, value := range rows {
				row := value.(map[string]any)
				if row["session"] != "regular" {
					continue
				}
				end, err := time.Parse(time.RFC3339Nano, row["end"].(string))
				if err != nil || end.In(realtime.Taipei).Format("15:04") > "13:25" || row["forming"] != false || row["source"] != input.source {
					t.Fatalf("%s %d: unexpected confirmed regular-session candle: %v", input.symbol, interval, row)
				}
			}
			blob, err := json.Marshal(rows)
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("PINE_HOUR_API %s %d %s", input.symbol, interval, blob)
		}
	}
	t.Logf("PINE_HOUR_INPUT %s", digest)
}
