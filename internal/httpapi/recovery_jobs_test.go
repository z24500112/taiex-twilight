package httpapi

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"twstock/internal/research"
)

func TestRecoveryJobCurrentErrorsAndHistoryRemainVisible(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO jobs(kind,state,message) VALUES('datasets','completed_with_errors','current transport error');
 INSERT INTO jobs(kind,state,resolved_at,resolution) VALUES('datasets','completed_with_errors',now(),'same gap was verified');
 INSERT INTO jobs(kind,state,message) VALUES('datasets','waiting','waiting for source revision');
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,state,retry_kind)
 SELECT id,'2330','TaiwanStockKBar','2026-11-17','2026-11-17','pending','source_missing' FROM jobs WHERE state='waiting';`)
	for _, tc := range []struct {
		filter string
		want   int
	}{{"errors", 1}, {"resolved", 1}, {"data_pending", 1}, {"completed", 2}} {
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/jobs?state="+tc.filter, nil)
		if status != 200 || out["total"] != float64(tc.want) {
			t.Fatal(tc.filter, status, out)
		}
	}
	status, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/jobs/schedules", nil)
	if status != 200 {
		t.Fatal(status, out)
	}
	counts := map[string]float64{}
	for _, r := range out["counts"].([]any) {
		x := r.(map[string]any)
		counts[x["state"].(string)] = x["count"].(float64)
	}
	if counts["completed_with_errors"] != 1 || counts["resolved"] != 1 || counts["data_pending"] != 1 {
		t.Fatal(counts)
	}
	var id int64
	f.app.S.DB.QueryRow(context.Background(), `SELECT id FROM jobs WHERE resolved_at IS NOT NULL`).Scan(&id)
	status, out = otpHTTP(t, f.client, f.srv.URL, "POST", fmt.Sprintf("/jobs/%d/control", id), map[string]any{"action": "retry"})
	if status != 409 {
		t.Fatal("resolved duplicate was restarted", status, out)
	}
}

func TestResearchAllSymbolsHandlesNullEmptyAndExplicitLists(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('9791','stock a','twse','stock','2020-01-01'),('9792','stock b','tpex','stock','2020-01-01'),('9793','other market','emerging','stock','2020-01-01');
 INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
 SELECT symbol,'2026-11-10',100,101,99,100,1000,100000,market,'fixture',1 FROM instruments WHERE symbol IN ('9791','9792','9793');`)
	for _, tc := range []struct {
		symbols []string
		want    int
	}{{nil, 2}, {[]string{}, 2}, {[]string{"9791"}, 1}, {[]string{"9793"}, 0}} {
		d := research.DefaultDefinition()
		d.Symbols = tc.symbols
		d.Markets = []string{"twse", "tpex"}
		got, e := research.Universe(context.Background(), f.app.S, d, "2026-11-10", "2026-11-10")
		if e != nil || len(got) != tc.want {
			t.Fatal(tc, got, e)
		}
		sd := research.ScreenDefinition{Symbols: tc.symbols, Markets: d.Markets}
		got, e = research.ScreenUniverse(context.Background(), f.app.S.DB, sd, "2026-11-10", 1, nil)
		// Explicit screen symbols outside selected markets are retained as
		// diagnostics by the existing screen contract; check the all-stock case.
		if len(tc.symbols) == 0 && (e != nil || len(got) != 2) {
			t.Fatal("screen all symbols", got, e)
		}
	}
}

// The last price is read only for a stock without a market period or a listing
// date; what the universe says of the others must not depend on it.
func TestScreenUniverseMarketAndListingFallbacks(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('9781','period','twse','stock','2020-01-01'),('9782','price','twse','stock','2020-01-01'),
 ('9783','neither','twse','stock','2020-01-01'),('9784','undated','twse','stock',NULL),('9785','undated later','twse','stock',NULL),('9786','undated price','twse','stock',NULL);
 DELETE FROM market_periods WHERE symbol LIKE '978_';
 INSERT INTO market_periods(symbol,market,from_date,source) VALUES('9781','tpex','2020-01-01','fixture'),('9784','tpex','2020-01-01','fixture'),('9785','tpex','2020-01-01','fixture');
 INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
 SELECT v.symbol,v.date::date,100,101,99,100,1000,100000,v.market,'fixture',1 FROM (VALUES('9781','2026-11-09','twse'),('9782','2026-11-06','emerging'),('9782','2026-11-09','tpex'),
 ('9784','2026-11-09','twse'),('9785','2026-11-11','twse'),('9786','2026-11-09','tpex'),('9781','2026-11-12','twse')) v(symbol,date,market)`)
	for _, tc := range []struct{ date, want string }{
		{"2026-11-10", "9781 tpex,9782 tpex,9783 twse,9784 tpex,9786 tpex"},
		{"2026-11-06", "9781 tpex,9783 twse"},
		{"2026-11-11", "9781 tpex,9782 tpex,9783 twse,9784 tpex,9785 tpex,9786 tpex"},
	} {
		got, err := research.ScreenUniverse(context.Background(), f.app.S.DB, research.ScreenDefinition{Markets: []string{"twse", "tpex"}}, tc.date, 1, nil)
		if err != nil {
			t.Fatal(tc.date, err)
		}
		list := []string{}
		for _, stock := range got {
			if strings.HasPrefix(stock.Symbol, "978") {
				list = append(list, stock.Symbol+" "+stock.Market)
			}
		}
		if have := strings.Join(list, ","); have != tc.want {
			t.Fatalf("%s: %s, want %s", tc.date, have, tc.want)
		}
	}
}

func TestRetryTargetsTransferredCheckpoints(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO jobs(id,kind,state,params) VALUES(501,'datasets','completed','{"purpose":"release-dataset"}'),(502,'datasets','waiting','{"purpose":"release-repair"}');
 INSERT INTO job_items(id,job_id,symbol,dataset,start_date,end_date,state,retry_kind,attempts,next_run) VALUES
 (601,501,'4738','broker','2026-11-26','2026-11-26','superseded','',6,now()+interval '7 days'),
 (602,502,'4738','broker','2026-11-26','2026-11-26','pending','publication',6,now()+interval '7 days'),
 (603,502,'8084','broker','2026-11-26','2026-11-26','pending','publication',4,now()+interval '7 days');
 INSERT INTO release_repair_links VALUES(601,602)`)
	for _, id := range []int{501, 502} {
		status, out := otpHTTP(t, f.client, f.srv.URL, "POST", fmt.Sprintf("/jobs/%d/control", id), map[string]any{"action": "retry"})
		if status != 200 {
			t.Fatal(id, status, out)
		}
		var closed, firstDue, secondDue bool
		err := f.app.S.DB.QueryRow(context.Background(), `SELECT (SELECT state='completed' FROM jobs WHERE id=501),
 (SELECT next_run<=now() AND attempts=6 FROM job_items WHERE id=602),(SELECT next_run<=now() AND attempts=4 FROM job_items WHERE id=603)`).Scan(&closed, &firstDue, &secondDue)
		if err != nil || !closed || !firstDue || secondDue != (id == 502) {
			t.Fatal(id, closed, firstDue, secondDue, err)
		}
	}
}
