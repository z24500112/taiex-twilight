package httpapi

import (
	"compress/gzip"
	"crypto/sha256"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"slices"
	"strconv"
	"testing"
	"time"
)

func TestPineExchangeClosingVolume(t *testing.T) {
	openGzip := func(name string) *gzip.Reader {
		t.Helper()
		f, err := os.Open("../../testdata/" + name)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { f.Close() })
		r, err := gzip.NewReader(f)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { r.Close() })
		return r
	}
	var site struct {
		Through     string
		Instruments []struct {
			Symbol, Name, Market string
			Bars                 []struct {
				Date, Source string
				Volume       int64
			}
		}
	}
	if err := json.NewDecoder(openGzip("pine-site-taiwan-exchange-volume-20261127.json.gz")).Decode(&site); err != nil {
		t.Fatal(err)
	}
	native, err := csv.NewReader(openGzip("pine-tv-taiwan-exchange-volume-20261127-eight-stocks.csv.gz")).ReadAll()
	if err != nil || len(site.Instruments) != 8 || len(native) != 301 || native[300][0] != "1795741200" {
		t.Fatal("unexpected exchange capture", err)
	}
	f := recoverySetup(t)
	get := func(symbol, query string) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/prices/"+symbol+"?end="+site.Through+"&volume_basis=twse_non_block&"+query, nil)
		if status != 200 {
			t.Fatal(status, out)
		}
		rows := out["items"].([]any)
		if len(rows) != 1 {
			t.Fatalf("%s: %d prices", symbol, len(rows))
		}
		return rows[0].(map[string]any)
	}
	for _, s := range site.Instruments {
		i := slices.Index(native[0], s.Symbol+" shares")
		if i < 0 {
			t.Fatal("missing native volume", s.Symbol)
		}
		want, err := strconv.ParseInt(native[300][i], 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		b := s.Bars[len(s.Bars)-1]
		if b.Date != site.Through {
			t.Fatal(b.Date)
		}
		f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES($1,$2,$3,'stock')`, s.Symbol, s.Name, s.Market)
		f.sql(t, `INSERT INTO prices(symbol,date,market,source,volume,revision) VALUES($1,$2,$3,$4,$5,1)`, s.Symbol, b.Date, s.Market, b.Source, b.Volume)
		for _, query := range []string{"history=all", "start=" + site.Through} {
			row := get(s.Symbol, query)
			if row["volume"] != float64(b.Volume) || row["non_block_volume"] != float64(want) || row["volume_basis"] != s.Market+"_non_block" {
				t.Fatal(row)
			}
		}
	}
	for _, change := range []string{"market='twse'", "market='tpex',volume=volume+1", "volume=volume-1,source='other'"} {
		f.sql(t, "UPDATE prices SET "+change+" WHERE symbol='6488'")
		if row := get("6488", "history=all"); row["non_block_volume"] != nil || row["volume_basis"] != "unverified" {
			t.Fatal(row)
		}
	}
	if hasDatedSplitNotice("5274", "2022-06-27") || !hasDatedSplitNotice("5274", "2022-06-28") {
		t.Fatal("incorrect ex-rights boundary")
	}
	status, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-adjustments/TPEX:5274?from=2025-09-02&end="+site.Through+"&mode=default", nil)
	if status != 200 {
		t.Fatal(status, out)
	}
	want := []any{map[string]any{"date": "2026-07-07", "price": 0.90909, "volume": 1.0 / 0.90909}}
	if !reflect.DeepEqual(out["items"], want) {
		t.Fatal(out)
	}
}

func checkPineVolumeReceipt(t *testing.T, filename string, rows []any) {
	t.Helper()
	raw, err := os.ReadFile("../../testdata/" + filename)
	if err != nil {
		t.Fatal(err)
	}
	var saved []map[string]any
	if err = json.Unmarshal(raw, &saved); err != nil {
		t.Fatal(err)
	}
	if len(rows) != len(saved) {
		t.Fatalf("%s: expected %d rows, received %d", filename, len(saved), len(rows))
	}
	for i, item := range rows {
		row := item.(map[string]any)
		for _, key := range []string{"date", "open", "high", "low", "close", "market", "volume_basis", "non_block_volume"} {
			got, ok := row[key]
			if !ok || !reflect.DeepEqual(got, saved[i][key]) {
				t.Fatalf("%s %v %s: received %v, expected %v", filename, row["date"], key, got, saved[i][key])
			}
		}
	}
}

func TestPineTWSEHistoricalBlockVolume(t *testing.T) {
	file, err := os.Open("../../testdata/pine-site-taiwan-volume-history-20261126-prices.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	reader, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	var snapshot struct{ Prices json.RawMessage }
	if err := json.NewDecoder(reader).Decode(&snapshot); err != nil {
		t.Fatal(err)
	}
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock')`)
	f.sql(t, `INSERT INTO prices(symbol,date,open,high,low,close,volume,market,source,revision)
		SELECT '2330',date,open,high,low,close,source_volume,market,source,1 FROM jsonb_to_recordset($1)
		AS r(date date,open numeric,high numeric,low numeric,close numeric,source_volume bigint,market text,source text)
		WHERE date BETWEEN '2021-08-01' AND '2021-11-30'`, snapshot.Prices)
	get := func(query string) []any {
		t.Helper()
		status, data := otpHTTP(t, f.client, f.srv.URL, "GET", "/prices/2330?volume_basis=twse_non_block&"+query, nil)
		if status != 200 {
			t.Fatalf("volume API %s: %d %v", query, status, data)
		}
		return data["items"].([]any)
	}
	var official []struct {
		Date                  string
		Total, Single, Basket int64
	}
	if err := json.Unmarshal(pineTWSEBlockHistory["2330"], &official); err != nil {
		t.Fatal(err)
	}
	rows := get("history=all&end=2021-11-30")
	if len(rows) != 84 || len(official) < len(rows) {
		t.Fatalf("expected 84 stock days, got %d", len(rows))
	}
	var receipt []map[string]any
	for i, fact := range official[:len(rows)] {
		row := rows[i].(map[string]any)
		if row["date"] != fact.Date || row["volume"] != float64(fact.Total) || row["non_block_volume"] != float64(fact.Total-fact.Single-fact.Basket) ||
			row["volume_basis"] != "twse_non_block" {
			t.Fatalf("wrong dated volume: %v", row)
		}
		point := map[string]any{}
		for _, key := range []string{"date", "open", "high", "low", "close", "non_block_volume", "volume_basis", "market"} {
			point[key] = row[key]
		}
		receipt = append(receipt, point)
	}
	data, err := json.Marshal(receipt)
	if err != nil {
		t.Fatal(err)
	}
	checkPineVolumeReceipt(t, "pine-site-taiwan-dividend-history-volume-api-20261126.json", rows)
	t.Logf("PINE_TWSE_BLOCK_HISTORY_API %s", data)
	august := get("start=2021-08-01&end=2021-08-31")
	if len(august) != 22 || august[21].(map[string]any)["non_block_volume"] != float64(54534407) {
		t.Fatal("August 31 basket not deducted")
	}
	f.sql(t, `UPDATE prices SET volume=volume+1 WHERE symbol='2330' AND date='2021-08-31'`)
	if get("start=2021-08-31&end=2021-08-31")[0].(map[string]any)["non_block_volume"] != nil {
		t.Fatal("conflicting total received a verified volume")
	}
	f.sql(t, `INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows)
		VALUES('2330','TaiwanStockBlockTrade','2021-09-07','2021-09-07','finmind','fetched',1);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		VALUES('TaiwanStockBlockTrade','2330','2021-09-07','0','{"volume":null}',1)`)
	if get("start=2021-09-07&end=2021-09-07")[0].(map[string]any)["non_block_volume"] != nil {
		t.Fatal("fallback masked conflicting coverage")
	}
}

// 11/20 facts are the exchange total and seven saved TaiwanStockBlockTrade
// prints. The public chart expresses volume in millions to two decimal places.
func TestPineTWSEDailyVolumeExcludesOnlyDocumentedBlockTrades(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock');
		INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES
		('2330','2026-11-20',88179393,'twse','finmind',1),('2330','2026-11-19',200,'twse','twse_official',1),
		('2330','2026-11-18',1000,'twse','finmind',1),('2330','2026-11-17',900,'twse','finmind',1),
		('2330','2026-11-16',120,'twse','twse_official',1),('2330','2026-11-13',100,'twse','finmind',1);
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows)
		VALUES('','TaiwanStockBlockTrade','2026-11-16','2026-11-20','finmind','fetched',36);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockBlockTrade','2330','2026-11-20',n::text,jsonb_build_object('volume',qty),1
		FROM (VALUES(0,356880),(1,87120),(2,14000),(3,10000),(4,8000),(5,79000),(6,78000))v(n,qty);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockBlockTrade','2330','2026-11-19','0','{"volume":20}',1),
		('TaiwanStockBlockTrade','2330','2026-11-19','1','{"volume":20}',1),
		('TaiwanStockPrice','2330','2026-11-19','0','{"Trading_Volume":240}',1),
		('TaiwanStockBlockTrade','2330','2026-11-17','0','{"volume":null}',1),
		('TaiwanStockBlockTrade','2330','2026-11-16','0','{"volume":20}',1),
		('TaiwanStockPrice','2330','2026-11-16','0','{"Trading_Volume":120}',1);`)
	get := func(query string) []any {
		t.Helper()
		code, data := otpHTTP(t, f.client, f.srv.URL, "GET", "/prices/2330?history=all&end=2026-11-20"+query, nil)
		if code != 200 {
			t.Fatal(code, data)
		}
		return data["items"].([]any)
	}
	raw := get("")
	plain := raw[len(raw)-1].(map[string]any)
	if _, found := plain["non_block_volume"]; found || plain["volume"] != 88179393.0 {
		t.Fatal(plain)
	}
	items := get("&volume_basis=twse_non_block")
	want := []any{nil, 100.0, nil, 1000.0, 200.0, 87546393.0}
	if len(items) != len(want) {
		t.Fatal(items)
	}
	for i, item := range items {
		row := item.(map[string]any)
		if v, present := row["non_block_volume"]; !present || v != want[i] {
			t.Fatal(row)
		}
		if (row["volume_basis"] == "unverified") != (want[i] == nil) {
			t.Fatal(row)
		}
	}
}

// The evening's scripts run before the day's block trades are published.
func TestPineVolumeOfTheNewestDay(t *testing.T) {
	f := recoverySetup(t)
	taipei := time.Now().In(time.FixedZone("Asia/Taipei", 8*3600))
	day := func(back int) string { return taipei.AddDate(0, 0, -back).Format("2006-01-02") }
	f.sql(t, fmt.Sprintf(`INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock');
		INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES('2330','%s',700,'twse','finmind',1),
		('2330','%s',800,'twse','finmind',1),('2330','%s',900,'twse','finmind',1),('2330','%s',1000,'twse','finmind',1);
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows) VALUES('','TaiwanStockBlockTrade','%s','%s','finmind','fetched',36)`,
		day(40), day(2), day(1), day(0), day(5), day(1)))
	expect := func(name string, want ...any) {
		t.Helper()
		code, data := otpHTTP(t, f.client, f.srv.URL, "GET", "/prices/2330?history=all&end="+day(0)+"&volume_basis=twse_non_block", nil)
		items, _ := data["items"].([]any)
		if code != 200 || len(items)*2 != len(want) {
			t.Fatal(name, code, data)
		}
		for i, item := range items {
			if row := item.(map[string]any); row["non_block_volume"] != want[i*2] || row["volume_basis"] != want[i*2+1] {
				t.Fatal(name, row["date"], row["non_block_volume"], row["volume_basis"])
			}
		}
	}
	expect("before the report", nil, "unverified", 800., "twse_non_block", 900., "twse_non_block", 1000., "provisional")
	f.sql(t, fmt.Sprintf(`UPDATE coverage SET end_date='%s';
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockBlockTrade','2330','%s','0','{"volume":150}',1)`, day(0), day(0)))
	expect("after it", nil, "unverified", 800., "twse_non_block", 900., "twse_non_block", 850., "twse_non_block")
	// A report missing for more than a week is a gap, not a delay.
	f.sql(t, fmt.Sprintf(`DELETE FROM dataset_records WHERE dataset='TaiwanStockBlockTrade'; UPDATE coverage SET start_date='%s',end_date='%s'`, day(60), day(50)))
	expect("a gap", nil, "unverified", 800., "provisional", 900., "provisional", 1000., "provisional")
}

func TestPineTaiwanPeriodDailyInputs(t *testing.T) {
	checkPinePeriodDailyInputs(t, "pine-site-taiwan-period-volume-20261125.json", "2026-11-24", "PINE_PERIOD_DAILY", []float64{68998106, 11501344})
}

func TestPineETFBlockVolume(t *testing.T) {
	file, err := os.Open("../../testdata/pine-site-taiwan-true-range-20261126-etf.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	reader, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	var snapshot struct{ Prices json.RawMessage }
	if err := json.NewDecoder(reader).Decode(&snapshot); err != nil {
		t.Fatal(err)
	}
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('00981A','主動統一台股增長','twse','etf')`)
	f.sql(t, `INSERT INTO prices(symbol,date,open,high,low,close,volume,market,source,revision)
		SELECT '00981A',p.date,p.open,p.high,p.low,p.close,p.source_volume,p.market,p.source,1
		FROM jsonb_to_recordset($1) AS p(date date,open numeric,high numeric,low numeric,close numeric,source_volume bigint,market text,source text)
		WHERE p.date IN ('2026-04-30','2026-05-08','2026-05-15','2026-06-05','2026-06-12','2026-06-26','2026-11-26')`, snapshot.Prices)
	get := func(query string) []any {
		t.Helper()
		status, data := otpHTTP(t, f.client, f.srv.URL, "GET", "/prices/00981A?volume_basis=twse_non_block&"+query, nil)
		if status != 200 {
			t.Fatalf("price API: %d %v", status, data)
		}
		return data["items"].([]any)
	}
	rows := get("history=all&end=2026-11-26")
	expected := []float64{403590807, 535264194, 462469869, 342381984, 279475644, 360201055, 619194428}
	if len(rows) != len(expected) {
		t.Fatalf("expected seven verified dates, received %d", len(rows))
	}
	for i, record := range rows {
		row := record.(map[string]any)
		if row["non_block_volume"] != expected[i] || row["volume_basis"] != "twse_non_block" {
			t.Fatal(row)
		}
	}
	checkPineVolumeReceipt(t, "pine-site-taiwan-etf-volume-20261127-api.json", rows)
	raw, err := json.Marshal(rows)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("PINE_ETF_VOLUME_API %s", raw)
	// The exchange receipt only applies to a matching inclusive total.
	f.sql(t, `UPDATE prices SET volume=volume+1 WHERE symbol='00981A' AND date='2026-11-26'`)
	revised := get("start=2026-11-26&end=2026-11-26")
	if len(revised) != 1 || revised[0].(map[string]any)["non_block_volume"] != nil {
		t.Fatalf("a revised input received stale official volume: %v", revised)
	}
}

func TestPineDividendRecentDailyVolume(t *testing.T) {
	rows := checkPinePeriodDailyInputs(t, "pine-site-taiwan-dividend-history-20261123-to-26-db.json", "2026-11-26", "PINE_RECENT_VOLUME", []float64{68998106, 11501344, 83937914, 44449745})
	checkPineVolumeReceipt(t, "pine-site-taiwan-dividend-history-20261123-to-26-api.json", rows)
}

func checkPinePeriodDailyInputs(t *testing.T, name, cutoff, label string, volumes []float64) []any {
	t.Helper()
	data, err := os.ReadFile("../../testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	var snapshot struct {
		Symbol                    string
		Prices, Coverage, Records json.RawMessage
	}
	if err := json.Unmarshal(data, &snapshot); err != nil {
		t.Fatal(err)
	}
	if snapshot.Symbol != "2330" {
		t.Fatalf("unexpected replay instrument %q", snapshot.Symbol)
	}
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock')`)
	f.sql(t, `INSERT INTO prices(symbol,date,open,high,low,close,volume,market,source,revision,updated_at)
		SELECT symbol,date,open,high,low,close,volume,market,source,revision,updated_at FROM jsonb_to_recordset($1)
		AS r(symbol text,date date,open numeric,high numeric,low numeric,close numeric,volume bigint,market text,source text,revision bigint,updated_at timestamptz)`, snapshot.Prices)
	f.sql(t, `INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows,checked_at)
		SELECT symbol,dataset,start_date,end_date,source,status,rows,checked_at FROM jsonb_to_recordset($1)
		AS r(symbol text,dataset text,start_date date,end_date date,source text,status text,rows int,checked_at timestamptz)`, snapshot.Coverage)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision,fetched_at)
		SELECT dataset,symbol,date,record_index::text,payload,revision,fetched_at FROM jsonb_to_recordset($1)
		AS r(dataset text,symbol text,date date,record_index int,payload jsonb,revision bigint,fetched_at timestamptz)`, snapshot.Records)
	status, response := otpHTTP(t, f.client, f.srv.URL, "GET", "/prices/2330?history=all&end="+cutoff+"&volume_basis=twse_non_block", nil)
	rows, ok := response["items"].([]any)
	if status != 200 || !ok || len(rows) != len(volumes) {
		t.Fatalf("expected %d archived days: %d %v", len(volumes), status, response)
	}
	for i, want := range volumes {
		row := rows[i].(map[string]any)
		if row["volume_basis"] != "twse_non_block" || row["non_block_volume"] != want {
			t.Fatalf("unexpected non-block volume: %v", row)
		}
	}
	blob, err := json.Marshal(rows)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%s_API %s %s", label, snapshot.Symbol, blob)
	t.Logf("%s_INPUT %x", label, sha256.Sum256(data))
	return rows
}

func TestPineTPEXDailiesUseVerifiedNonBlockVolume(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('6488','環球晶','tpex','stock');
		INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES
		('6488','2025-08-29',1578035,'tpex','finmind',1),
		('6488','2026-10-20',11865479,'tpex','tpex_official',1),
		('6488','2026-10-21',900,'tpex','tpex_official',1),
		('6488','2026-10-22',1000,'tpex','finmind',1);
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows)
		VALUES('','TaiwanStockBlockTrade','2025-08-29','2026-10-21','finmind','fetched',3);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockBlockTrade','6488','2025-08-29','0','{"volume":59000}',1),
		('TaiwanStockBlockTrade','6488','2026-10-20','0','{"volume":85000}',1),
		('TaiwanStockBlockTrade','6488','2026-10-21','0','{"volume":100}',1),
		('TaiwanStockPrice','6488','2026-10-20','0','{"Trading_Volume":11865479}',1),
		('TaiwanStockPrice','6488','2026-10-21','0','{"Trading_Volume":1000}',1);`)
	status, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/prices/6488?history=all&end=2026-10-22&volume_basis=twse_non_block", nil)
	if status != 200 {
		t.Fatal(status, out)
	}
	want := []any{1519035.0, 11780479.0, 900.0, nil}
	items := out["items"].([]any)
	if len(items) != len(want) {
		t.Fatal(items)
	}
	for i, item := range items {
		row := item.(map[string]any)
		basis := "tpex_non_block"
		if want[i] == nil {
			basis = "unverified"
		}
		if row["non_block_volume"] != want[i] || row["volume_basis"] != basis {
			t.Fatal(row)
		}
	}
}
