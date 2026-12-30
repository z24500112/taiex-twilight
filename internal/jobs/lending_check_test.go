package jobs

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"twstock/internal/provider"
)

// The lending trades come a month at a time, the whole history once and then
// the last days after each post-close; a day read again replaces its figures.
func TestLendingCheck(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	read, asked := lendingTrades, []string{}
	defer func() { lendingTrades = read }()
	published := "2026-12-24"
	lendingTrades = func(_ context.Context, _ *provider.Official, from, to time.Time) (map[string]provider.LendingDay, error) {
		key := from.Format(time.DateOnly) + ">" + to.Format(time.DateOnly)
		asked = append(asked, key)
		if len(asked) == 1 {
			return nil, errors.New("連線失敗")
		}
		out := map[string]provider.LendingDay{}
		for _, day := range []string{"2021-08-02", "2026-12-23", "2026-12-24", "2026-12-25"} {
			if at, _ := time.Parse(time.DateOnly, day); !at.Before(from) && !at.After(to) && day <= published {
				out[day] = provider.LendingDay{Trades: 2, Lots: 10, BySymbol: map[string]int64{"2330": 7, "2106": 3}}
			}
		}
		return out, nil
	}
	run := func(count int, start, end string) {
		t.Helper()
		for range 2 {
			if err := w.scheduleLendingCheck(ctx); err != nil {
				t.Fatal(err)
			}
		}
		var n, total int
		var id int64
		var from, to, state string
		if err := s.DB.QueryRow(ctx, `SELECT count(*) OVER (),id,params->>'start',params->>'end' FROM jobs WHERE params->>'purpose'='lending-check' ORDER BY id DESC LIMIT 1`).Scan(&n, &id, &from, &to); err != nil || n != count || from != start || to != end {
			t.Fatal(err, n, from, to)
		}
		for range 100 {
			exec(`UPDATE jobs SET state='running' WHERE id=$1`, id)
			var prepared bool
			s.DB.QueryRow(ctx, `SELECT COALESCE((checkpoint->>'prepared')::boolean,false) FROM jobs WHERE id=$1`, id).Scan(&prepared)
			w.lendingCheckStep(ctx, job{ID: id, Kind: "official", Prepared: prepared, Params: Params{Purpose: LendingCheckPurpose, Start: from, End: to}})
			if s.DB.QueryRow(ctx, `SELECT state,total FROM jobs WHERE id=$1`, id).Scan(&state, &total); state == "completed" || state == "completed_with_errors" {
				break
			}
		}
		if state != "completed" {
			t.Fatal(state, total)
		}
	}
	have := func() (days, lots string) {
		s.DB.QueryRow(ctx, `SELECT string_agg(date||' '||trades||' '||lots,'; ' ORDER BY date) FROM lending_days`).Scan(&days)
		s.DB.QueryRow(ctx, `SELECT string_agg(symbol||' '||date||' '||lots,'; ' ORDER BY symbol,date) FROM lending_lots WHERE date>='2026-12-24'`).Scan(&lots)
		return
	}
	exec(`INSERT INTO postclose_days(day,starts_at,finished_at) VALUES('2026-12-24',now(),now())`)
	run(1, lendingCheckFirst, "2026-12-24")
	if days, lots := have(); days != "2021-08-02 2 10; 2026-12-23 2 10; 2026-12-24 2 10" || lots != "2106 2026-12-24 3; 2330 2026-12-24 7" {
		t.Fatal(days, lots)
	}
	// 65 months, the newest first, once more after its failure.
	if len(asked) != 66 || asked[0] != "2026-12-01>2026-12-24" || asked[1] != asked[0] || asked[2] != "2026-11-01>2026-11-30" || asked[65] != "2021-08-02>2021-08-31" {
		t.Fatal(len(asked), asked[:3], asked[len(asked)-1])
	}
	// The next evening: not published yet, asked again an hour later.
	exec(`INSERT INTO postclose_days(day,starts_at,finished_at) VALUES('2026-12-25',now(),now())`)
	run(2, "2026-12-15", "2026-12-25")
	exec(`UPDATE jobs SET updated_at=now()-interval '2 hours'`)
	published = "2026-12-25"
	run(3, "2026-12-15", "2026-12-25")
	if days, _ := have(); !strings.HasSuffix(days, "2026-12-25 2 10") {
		t.Fatal(days)
	}
	exec(`UPDATE jobs SET updated_at=now()-interval '2 hours'`)
	if err := w.scheduleLendingCheck(ctx); err != nil {
		t.Fatal(err)
	}
	var n int
	if s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs WHERE params->>'purpose'='lending-check'`).Scan(&n); n != 3 {
		t.Fatal("a settled day was asked for again", n)
	}
}

// A stock without a row of the eight banks gets one from its whole branch
// report: their branches' sum, or zeros. One without its report stays missing
// until it comes, and FinMind's rows are left alone.
func TestBankDays(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO instruments(symbol,name,market,kind) SELECT s,s,CASE s WHEN '7000' THEN 'emerging' ELSE 'twse' END,'stock' FROM unnest(ARRAY['2330','1101','1102','1103','1104','7000']) s;
 INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d::date,true,'test' FROM unnest(ARRAY['2023-01-11','2023-01-12']) d;
 INSERT INTO prices(symbol,date,close,volume,market,source,revision) SELECT symbol,date,10,CASE symbol WHEN '1104' THEN 0 ELSE 5000 END,instruments.market,'test',1 FROM instruments,calendar;
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockGovernmentBankBuySell','2330','2023-01-12',k,jsonb_build_object('bank_name',b,'buy',9000,'sell',1000),1 FROM (VALUES('0','兆豐'),('1','八大官股')) v(k,b);
 INSERT INTO broker_branch_days(symbol,date,row_count,revision) SELECT symbol,date,3,1 FROM instruments,calendar WHERE symbol<>'1103'`)
	branch := func(symbol, date, id, name string, buy, sell int) {
		t.Helper()
		exec(`INSERT INTO broker_branch_daily(symbol,date,branch_id,name,buy,sell,revision) VALUES($1,$2,$3,$4,$5,$6,1)`, symbol, date, id, name, buy, sell)
	}
	branch("1101", "2023-01-12", "9A00", "永豐金", 5000, 0)
	branch("1101", "2023-01-12", "7030", "致和", 0, 3000)
	branch("1102", "2023-01-12", "7000", "兆豐", 2000, 500)
	branch("1102", "2023-01-12", "111A", "企銀民雄", 100, 0)
	branch("1102", "2023-01-12", "9A00", "永豐金", 0, 900)
	branch("2330", "2023-01-11", "5380", "第一金證券", 700, 200)
	exec(`INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) VALUES('2330','2023-01-11',1,1,15,'finmind',1)`)
	brokers := func() (out string) {
		s.DB.QueryRow(ctx, `SELECT string_agg(symbol||' '||date||' '||top_buy||' '||top_sell||' '||source,'; ' ORDER BY date,symbol) FROM broker_daily WHERE symbol<>'1104' AND top_buy+top_sell>0`).Scan(&out)
		return
	}
	now := time.Date(2026, 12, 30, 3, 0, 0, 0, time.UTC)
	rows := func() (out string) {
		s.DB.QueryRow(ctx, `SELECT string_agg(symbol||' '||date||' '||(payload->>'buy')||' '||(payload->>'sell'),'; ' ORDER BY date,symbol) FROM dataset_records WHERE dataset='TaiwanStockGovernmentBankBuySell' AND payload->>'bank_name'='八大官股'`).Scan(&out)
		return
	}
	days := func() (out string) {
		s.DB.QueryRow(ctx, `SELECT string_agg(date||' '||filled||' '||missing,'; ' ORDER BY date) FROM bank_days`).Scan(&out)
		return
	}
	for range 2 {
		if err := w.syncBankDays(ctx, now, time.Minute); err != nil {
			t.Fatal(err)
		}
		if got := rows(); got != "1101 2023-01-11 0 0; 1102 2023-01-11 0 0; 2330 2023-01-11 700 200; 1101 2023-01-12 0 0; 1102 2023-01-12 2100 500; 2330 2023-01-12 9000 1000" || days() != "2023-01-11 3 1; 2023-01-12 2 1" {
			t.Fatal(got, days())
		}
	}
	// 主力 comes from the same reports, and what the source has stands.
	if got := brokers(); got != "2330 2023-01-11 1 1 finmind; 1101 2023-01-12 5000 3000 branches; 1102 2023-01-12 1600 900 branches" {
		t.Fatal(got)
	}
	// Its report is asked for ahead of the rest of the branch history, once.
	asked := func() (out string) {
		s.DB.QueryRow(ctx, `SELECT string_agg(i.symbol||' '||i.start_date||' '||i.end_date||' '||i.state||' '||j.state||' '||j.total||' '||j.message,'; ' ORDER BY i.start_date,i.symbol) FROM jobs j JOIN job_items i ON i.job_id=j.id WHERE j.params->>'purpose'='chip-repair' AND i.dataset=$1`, branchReport).Scan(&out)
		return
	}
	if got := asked(); got != "1103 2023-01-11 2023-01-11 pending queued 2 集中回補，依各項原訂時間重試; 1103 2023-01-12 2023-01-12 pending queued 2 集中回補，依各項原訂時間重試" {
		t.Fatal(got)
	}
	var unreported int
	if s.DB.QueryRow(ctx, `SELECT count(*) FROM broker_daily WHERE symbol='1103'`).Scan(&unreported); unreported != 0 {
		t.Fatal("主力 without a report", unreported)
	}
	// A day of odd lots alone without a report is not one to wait for.
	exec(`UPDATE prices SET close=0 WHERE symbol='1103' AND date='2023-01-11'; UPDATE bank_days SET checked_at=now()-interval '13 hours'`)
	if err := w.syncBankDays(ctx, now, time.Minute); err != nil || days() != "2023-01-11 3 0; 2023-01-12 2 1" {
		t.Fatal(err, days())
	}
	exec(`UPDATE prices SET close=10 WHERE close=0; UPDATE bank_days SET missing=1`)
	// 1103's report has come; an old day is looked at again twelve hours later,
	// or an hour later where it was asked for first.
	exec(`INSERT INTO broker_branch_days(symbol,date,row_count,revision) SELECT '1103',date,1,1 FROM calendar; UPDATE bank_days SET checked_at=now()-interval '2 hours'`)
	if err := w.syncBankDays(ctx, now, time.Minute); err != nil || strings.Contains(rows(), "1103") {
		t.Fatal(err, rows())
	}
	exec(`UPDATE job_items SET state='fetched',finished_at=now() WHERE start_date='2023-01-11'; UPDATE bank_days SET checked_at=now()-interval '13 hours' WHERE date='2023-01-12'`)
	if err := w.syncBankDays(ctx, now, time.Minute); err != nil {
		t.Fatal(err)
	}
	if days() != "2023-01-11 4 0; 2023-01-12 3 0" || !strings.Contains(rows(), "1103 2023-01-12 0 0") {
		t.Fatal(rows(), days())
	}
	// A past day is filled from the reports there are, without 2330's too: it
	// is one of those that wait. The day itself waits for all of them.
	exec(`INSERT INTO calendar(market,date,is_open,source) VALUES('all','2023-01-13',true,'test'),('all','2026-12-30',true,'test');
 INSERT INTO prices(symbol,date,close,volume,market,source,revision) SELECT s,d::date,10,5000,'twse','test',1 FROM unnest(ARRAY['2330','1101']) s,unnest(ARRAY['2023-01-13','2026-12-30']) d;
 INSERT INTO broker_branch_days(symbol,date,row_count,revision) VALUES('1101','2023-01-13',1,1),('1101','2026-12-30',1,1)`)
	if err := w.syncBankDays(ctx, now, time.Minute); err != nil || days() != "2023-01-11 4 0; 2023-01-12 3 0; 2023-01-13 1 1" {
		t.Fatal(err, days())
	}
	// One the source has none of is not asked for again, nor is the last week's.
	exec(`DELETE FROM job_items; UPDATE bank_days SET checked_at=now()-interval '13 hours'`)
	exec(`INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows) VALUES('2330',$1,'2023-01-13','2023-01-13','finmind','source_missing',0)`, branchReport)
	exec(`INSERT INTO prices(symbol,date,close,volume,market,source,revision) SELECT '1101',CURRENT_DATE-3,10,5000,'twse','test',1 ON CONFLICT DO NOTHING`)
	if err := w.syncBankDays(ctx, now, time.Minute); err != nil || asked() != "" {
		t.Fatal(err, asked())
	}
	if err := w.fillBankDay(ctx, time.Now().AddDate(0, 0, -3).Format(time.DateOnly)); err != nil || asked() != "" {
		t.Fatal(err, asked())
	}
	exec(`DELETE FROM coverage; UPDATE bank_days SET checked_at=now()-interval '13 hours'`)
	if err := w.syncBankDays(ctx, now, time.Minute); err != nil || !strings.HasPrefix(asked(), "2330 2023-01-13 2023-01-13 pending queued 1 ") {
		t.Fatal(err, asked())
	}
}
