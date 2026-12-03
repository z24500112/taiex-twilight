package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// Run against disposable PostgreSQL fixtures and the actual production web bundle.
func TestPineWorkspaceBrowser(t *testing.T) {
	dist := os.Getenv("PINE_WEB_DIST")
	if dist == "" {
		t.Skip("set PINE_WEB_DIST and TEST_DATABASE_URL to run the browser acceptance test")
	}
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Fatal("TEST_DATABASE_URL is required for the Pine browser fixture")
	}
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	if !filepath.IsAbs(dist) {
		dist = filepath.Join(root, dist)
	}
	if _, err := os.Stat(filepath.Join(dist, "index.html")); err != nil {
		t.Fatal("PINE_WEB_DIST must contain a built index.html:", err)
	}
	scope := os.Getenv("PINE_QA_SCOPE")
	if usesAdjustedWeeksFixture(scope) {
		snapshot, through := "pine-site-taiwan-adjusted-weeks-20261203-inputs.json.gz", "2026-11-24"
		if scope != "taiwan-v6-adjusted-weeks" {
			snapshot, through = "pine-site-taiwan-closed-windows-20261203-inputs.json.gz", "2026-12-02"
		}
		if scope == "taiwan-v6-cross-market-fills" || scope == "taiwan-v6-hourly-arrays" || scope == "taiwan-v6-period-records" {
			snapshot = "pine-site-taiwan-cross-market-fills-20261203-inputs.json.gz"
		}
		f := adjustedWeeksFixture(t, snapshot, through)
		f.app.WebDir = dist
		runPineWorkspaceBrowser(t, root, f)
		return
	}
	withMinuteHistory := scope == "taiwan-v6-function-history" || scope == "taiwan-v6-collection-loops"
	if scope == "taiwan-v6-half-year" || withMinuteHistory {
		f, _ := filedHalfYearFixture(t)
		if withMinuteHistory {
			var extra map[string]json.RawMessage
			decodePineMinuteSnapshot(t, quoteTableMarket+"-inputs.json.gz", &extra)
			f.sql(t, "CREATE TABLE pine_function_quotes PARTITION OF sampled_minutes DEFAULT")
			seedQuoteTableMinutes(t, f, extra)
		}
		if os.Getenv("PINE_QUARTERLY_PRECISION_WORKSPACE_RECEIPT") != "" {
			seedQuarterlyIncome(t, f)
		}
		f.app.WebDir = dist
		runPineWorkspaceBrowser(t, root, f)
		return
	}
	f := recoverySetup(t)
	f.app.WebDir = dist
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on)
		VALUES('2330','台積電','twse','stock','2000-01-01');
		INSERT INTO calendar(market,date,is_open,source)
		SELECT 'all',d::date,extract(isodow FROM d)<6,'fixture'
		FROM generate_series('2026-01-01'::date, '2026-03-31'::date, interval '1 day') d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision)
		SELECT '2330',date,100+n,103+n,99+n,102+n,1000*n,(102+n)*1000*n,1,'twse','fixture',1
		FROM (SELECT date,row_number() OVER(ORDER BY date) n FROM calendar
			WHERE is_open AND date<='2026-03-02') days;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,market,source,revision)
		VALUES ('2330','2025-12-31',100,103,99,102,1000,'twse','fixture',1);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockPriceTick','2330','2026-03-02',n::text,jsonb_build_object('Time',tm,'deal_price',px,'volume',n),1
		FROM (VALUES(1,'09:00:00',11),(2,'09:00:00',13),(3,'13:33:00.901',16))t(n,tm,px);
		INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision)
		SELECT '2330','2026-03-02',timestamptz '2026-03-02T09:00:00+08:00'+n*interval '1 minute',
			'regular',100+n,100+n,100+n,100+n,1000,1 FROM generate_series(0,14) AS bars(n);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision,fetched_at) VALUES
		('TaiwanStockDividend','2330','2026-03-01','ann','{"AnnouncementDate":"2026-03-01","CashExDividendTradingDate":"2026-04-02","CashEarningsDistribution":2.75}',1,'2026-03-01');`)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT dataset,'2330','2025-12-31',key,
			jsonb_build_object('stock_id','2330','date','2025-12-31','type',key,'value',amount),1
		FROM (VALUES
			('TaiwanStockFinancialStatements','CostOfGoodsSold',394103585000),
			('TaiwanStockFinancialStatements','OperatingExpenses',88190790000),
			('TaiwanStockBalanceSheet','PropertyPlantAndEquipment',3691840916000),
			('TaiwanStockCashFlowsStatement','CashFlowsFromOperatingActivities',2274975625000),
			('TaiwanStockCashFlowsStatement','CashProvidedByInvestingActivities',-1144393407000),
			('TaiwanStockCashFlowsStatement','CashFlowsProvidedFromFinancingActivities',-440344692000)
		) AS fields(dataset,key,amount)`)
	f.sql(t, `INSERT INTO pine_forecasts(symbol,kind,event_id,available_ms,scheduled_ms,currency,fields,source,cancelled)
		SELECT 'TWSE:2330','earnings','browser-forecast',(extract(epoch FROM available)*1000)::bigint,
			(extract(epoch FROM timestamptz '2026-12-01T14:00:00+08')*1000)::bigint,'TWD',jsonb_build_object('eps',eps),'test',false
		FROM (VALUES(timestamptz '2026-11-20T09:00:00+08',8.25),(timestamptz '2026-11-20T12:00:00+08',9.5))v(available,eps)`)
	capture, err := os.ReadFile(filepath.Join(root, "testdata", "pine-twse-2330-daily-volume.json"))
	if err != nil {
		t.Fatal(err)
	}
	// Replay saved raw inputs through the same history API that feeds the UI.
	const rowsFrom = ` FROM jsonb_array_elements($1::jsonb->'items') v`
	for _, query := range []string{
		`INSERT INTO calendar(market,date,is_open,source) SELECT 'all',(v->>'date')::date,true,'fixture'` + rowsFrom,
		`INSERT INTO prices(symbol,date,open,high,low,close,volume,market,source,revision)
			SELECT v->>'symbol',(v->>'date')::date,(v->>'open')::numeric,(v->>'high')::numeric,(v->>'low')::numeric,
			(v->>'close')::numeric,(v->>'totalVolume')::bigint,v->>'market',v->>'source',1` + rowsFrom,
		`INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows)
			SELECT '','TaiwanStockBlockTrade',(v->>'date')::date,(v->>'date')::date,v->>'source','fetched',(v->>'batchRows')::int` + rowsFrom,
		`INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
			SELECT 'TaiwanStockBlockTrade',v->>'symbol',(v->>'date')::date,(n-1)::text,jsonb_build_object('volume',blocks.value),1` + rowsFrom +
			` CROSS JOIN LATERAL jsonb_array_elements(v->'blockVolumes') WITH ORDINALITY AS blocks(value,n)`,
	} {
		if _, err = f.app.S.DB.Exec(context.Background(), query, capture); err != nil {
			t.Fatal(err)
		}
	}
	if scope := os.Getenv("PINE_QA_SCOPE"); scope == "taiwan-v6" || scope == "taiwan-v6-charts" {
		seedPineBalanceSheets(t, f, "2317")
		seedPineStatementSnapshot(t, f, "6488", "pine-site-taiwan-profit-margins-20261128-inputs.json.gz")
		// The broker's price grid comes from the instrument endpoint, even
		// when the browser replays saved bars. These are the previous trading
		// days in pine-site-taiwan-exchange-volume-20261127.json.gz.
		f.sql(t, `INSERT INTO prices(symbol,date,open,high,low,close,volume,market,source,revision) VALUES
			('2330','2026-04-16',2080,2090,2055,2085,35974352,'twse','finmind',1),
			('2330','2026-11-26',2150,2170,2120,2145,45892693,'twse','finmind',1)`)
	}

	runPineWorkspaceBrowser(t, root, f)
}

func runPineWorkspaceBrowser(t *testing.T, root string, f *recoveryFixture) {
	t.Helper()
	base, err := url.Parse(f.srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	cookies := []map[string]string{}
	for _, c := range f.client.client.Jar.Cookies(base) {
		cookies = append(cookies, map[string]string{"name": c.Name, "value": c.Value, "url": f.srv.URL})
	}
	tokenJSON, err := json.Marshal(cookies)
	if err != nil {
		t.Fatal(err)
	}
	// Use the caller's integration-test timeout and leave time to report
	// browser output and release the disposable database on cancellation.
	ctx := t.Context()
	if deadline, ok := t.Deadline(); ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithDeadline(ctx, deadline.Add(-5*time.Second))
		defer cancel()
	}
	args := []string{filepath.Join(root, "web", "tests", "browser", "pine-workspace.cjs")}
	if usesAdjustedWeeksFixture(os.Getenv("PINE_QA_SCOPE")) {
		args = append([]string{"--experimental-strip-types"}, args...)
	}
	cmd := exec.CommandContext(ctx, "node", args...)
	cmd.Dir = filepath.Join(root, "web")
	cmd.Env = append(os.Environ(), "PINE_QA_URL="+f.srv.URL, "PINE_QA_COOKIES="+string(tokenJSON))
	output, err := cmd.CombinedOutput()
	for _, c := range cookies {
		output = bytes.ReplaceAll(output, []byte(c["value"]), []byte("[redacted]"))
	}
	if err != nil {
		t.Fatalf("Pine browser acceptance: %v\n%s", err, output)
	}
	t.Logf("%s", output)
}

func usesAdjustedWeeksFixture(scope string) bool {
	switch scope {
	case "taiwan-v6-adjusted-weeks", "taiwan-v6-closed-windows", "taiwan-v6-trade-minutes", "taiwan-v6-color-channels", "taiwan-v6-oca-fills", "taiwan-v6-cross-market-fills", "taiwan-v6-hourly-arrays", "taiwan-v6-period-records":
		return true
	}
	return false
}
