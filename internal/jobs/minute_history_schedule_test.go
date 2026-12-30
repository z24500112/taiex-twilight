package jobs

import (
	"context"
	"testing"
	"time"
)

// Every evening the stocks the day's corrections left out get their official
// minute K from one job a day, and the days missed before it are made up for.
func TestMinuteHistorySchedule(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	exec := func(sql string) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','a','twse','stock'),('0050','b','twse','etf'),('6182','c','tpex','stock'),('1101','d','twse','stock'),('1102','e','twse','stock'),('7000','f','emerging','stock'),('030001','g','twse','warrant');
 INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d::date,d<>'2026-12-25','test' FROM unnest(ARRAY['2026-12-01','2026-12-18','2026-12-24','2026-12-25','2026-12-29','2026-12-30']) d;
 INSERT INTO prices(symbol,date,close,volume,market,source,revision) SELECT i.symbol,c.date,CASE i.symbol WHEN '1101' THEN 0 ELSE 10 END,CASE i.symbol WHEN '1102' THEN 0 ELSE 5000 END,i.market,'test',1 FROM instruments i,calendar c WHERE c.is_open;
 INSERT INTO official_minute_days(symbol,date,row_count,revision) VALUES('2330','2026-12-29',266,1),('6182','2026-12-29',0,1);
 INSERT INTO dataset_schedule_runs(dataset,target_date,due_at,state) SELECT 'TaiwanStockPrice',date,now(),CASE date WHEN '2026-12-30' THEN 'running' ELSE 'completed' END FROM calendar;
 INSERT INTO jobs(kind,params,state) VALUES('datasets','{"purpose":"minute-history","start":"2026-12-16","end":"2026-12-18","datasets":["TaiwanStockKBar"]}','completed')`)
	jobs := func() (out string) {
		s.DB.QueryRow(ctx, `SELECT coalesce(string_agg((params->>'start')||' '||(params->>'end')||' '||(params->>'symbols')||' '||message,'; ' ORDER BY id),'') FROM jobs WHERE params->>'purpose'='minute-history' AND state='queued'`).Scan(&out)
		return
	}
	at := func(hour int) {
		t.Helper()
		if err := w.scheduleMinuteHistory(ctx, time.Date(2026, 12, 30, hour, 5, 0, 0, time.Local)); err != nil {
			t.Fatal(err)
		}
	}
	at(18)
	if got := jobs(); got != "" {
		t.Fatal("before the evening", got)
	}
	want := `2026-12-29 2026-12-29 ["0050", "6182"] 分鐘 K 補洞：2026-12-29 全市場官方分鐘 K; 2026-12-24 2026-12-24 ["0050", "2330", "6182"] 分鐘 K 補洞：2026-12-24 全市場官方分鐘 K`
	at(19)
	at(20)
	if got := jobs(); got != want {
		t.Fatal(got)
	}
	// The day itself once its prices are in.
	exec(`UPDATE dataset_schedule_runs SET state='completed'`)
	at(20)
	if got := jobs(); got != want+`; 2026-12-30 2026-12-30 ["0050", "2330", "6182"] 分鐘 K 補洞：2026-12-30 全市場官方分鐘 K` {
		t.Fatal(got)
	}
}
