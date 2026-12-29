package jobs

import (
	"bytes"
	"context"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"twstock/internal/provider"
)

// The check keeps the exchanges' figures of a day: a wrong row is corrected,
// a missing one added, the provider's empty dealer fields filled, and a row
// neither report lists zeroed (3665 did not trade on 2026-06-10; the
// provider repeats its 2017-12-18 figures). The provider's next import does
// not undo it, and the 外投本比 days that read the day are computed again.
func TestInstitutionCheck(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,listed_on) VALUES('2330','台積電','twse','1994-09-05'),('2303','聯電','twse',NULL),('2471','資通','twse',NULL),('3665','貿聯-KY','twse','2011-04-21'),('3324','雙鴻','tpex',NULL),('1260','興櫃股','emerging',NULL),('3081','當時興櫃','tpex','2015-07-22'),('6805','當時興櫃','twse',NULL);
 INSERT INTO instrument_events(symbol,kind,start_date,observed_on,source,source_key,reason) VALUES
 ('2330','listing','1994-09-05','2026-11-05','twse-companies','2330','官方公司掛牌日期'),
 ('2303','listing','1985-07-16','2026-11-05','twse-companies','2303','官方公司掛牌日期'),
 ('3665','listing','2011-04-28','2026-11-05','twse-companies','3665','官方公司掛牌日期'),
 ('3324','listing','2004-09-27','2026-11-05','tpex-companies','3324','官方公司掛牌日期'),
 ('3081','listing','2015-07-22','2026-11-05','tpex-companies','3081','官方公司掛牌日期'),
 ('6805','listing','2026-07-01','2026-11-05','twse-companies','6805','官方公司掛牌日期'),
 ('6805','listing','2026-01-05','2026-11-05','emerging-companies','6805','興櫃登錄');
 INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES('3665','2026-06-10',0,'twse','test',1),('1260','2026-06-10',23478,'emerging','test',1),('6805','2026-06-10',5000,'twse','test',1);
 INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision) VALUES
 ('1260','2026-06-10',0,3000,0,0,0,0,'finmind',1),
 ('6805','2026-06-10',4000,0,0,0,0,0,'finmind',1),
 ('3081','2015-06-10',10000,0,0,0,0,0,'finmind',1),
 ('3665','2015-06-10',1000,0,0,0,0,0,'finmind',1);
 INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision) VALUES
 ('2330','2026-06-10',22444418,37987280,116156,119953,4165628,4896542,'finmind',1),
 ('3665','2026-06-10',567000,392000,109000,54000,245000,26000,'finmind',1),
 ('3324','2026-06-10',867528,1881977,0,0,193942,400000,'finmind',1),
 ('2471','2026-06-10',80002,80000,0,0,NULL,NULL,'finmind',1);
 INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d::date,true,'test' FROM generate_series('2026-06-01'::date,'2026-07-31'::date,interval '1 day') d WHERE extract(isodow FROM d)<6;
 INSERT INTO foreign_trust_rank_days(date,signature,row_count,computed_at) SELECT date,'x',1,now() FROM calendar WHERE market='all'`); err != nil {
		t.Fatal(err)
	}
	flow := func(fb, fs, tb, ts, db, ds int64) provider.InstitutionFlow {
		return provider.InstitutionFlow{ForeignBuy: fb, ForeignSell: fs, TrustBuy: tb, TrustSell: ts, DealerBuy: db, DealerSell: ds}
	}
	twse := map[string]provider.InstitutionFlow{
		"2330": flow(22444418, 37987280, 116156, 119953, 4165628, 4896542),
		"2303": flow(121536020, 106935663, 3562070, 75390547, 8359301, 5546705),
		"2471": flow(80002, 80000, 0, 0, 11000, 12000),
		"9999": flow(1, 0, 0, 0, 0, 0),
	}
	tpex := map[string]provider.InstitutionFlow{"3324": flow(867528, 1881977, 0, 0, 193942, 403736)}
	tpexOK := true
	old := institutionReports
	t.Cleanup(func() { institutionReports = old })
	institutionReports = func(context.Context, *provider.Official, time.Time) (map[string]provider.InstitutionFlow, bool, map[string]provider.InstitutionFlow, bool, error) {
		return twse, true, tpex, tpexOK, nil
	}
	p := Params{Purpose: InstitutionCheckPurpose, Start: "2026-06-10", End: "2026-06-10"}
	var id int64
	if err := s.DB.QueryRow(ctx, `INSERT INTO jobs(kind,params,state) VALUES('official',$1,'running') RETURNING id`, marshal(p)).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if err := w.step(ctx, job{ID: id, Kind: "official", Params: p}); err != nil {
		t.Fatal(err)
	}
	if err := w.step(ctx, job{ID: id, Kind: "official", Params: p, Prepared: true}); err != nil {
		t.Fatal(err)
	}
	var msg string
	var count int
	s.DB.QueryRow(ctx, `SELECT message,row_count FROM job_items WHERE job_id=$1`, id).Scan(&msg, &count)
	if msg != "已依官方日報核對：修正 1 筆、歸零 1 筆、補上 1 筆、補齊自營商 1 筆" || count != 4 {
		t.Fatal(msg, count)
	}
	type row struct {
		fb, fs, tb, ts, db, ds int64
		source                 string
	}
	get := func(symbol string) row {
		var r row
		if err := s.DB.QueryRow(ctx, `SELECT foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source FROM institutional WHERE symbol=$1 AND date='2026-06-10'`, symbol).Scan(&r.fb, &r.fs, &r.tb, &r.ts, &r.db, &r.ds, &r.source); err != nil {
			t.Fatal(symbol, err)
		}
		return r
	}
	if r := get("3665"); r != (row{source: "official_check"}) {
		t.Fatal("3665", r)
	}
	if r := get("3324"); r.ds != 403736 || r.source != "tpex_official" {
		t.Fatal("3324", r)
	}
	if r := get("2303"); r.db != 8359301 || r.source != "twse_official" {
		t.Fatal("2303", r)
	}
	if r := get("2471"); r.db != 11000 || r.ds != 12000 || r.source != "twse_official" {
		t.Fatal("2471", r)
	}
	if r := get("2330"); r.source != "finmind" {
		t.Fatal("an equal row was rewritten", r)
	}
	// The emerging market's trading is in neither report: neither of a stock
	// emerging today, nor of one listed since, whose daily prices give
	// today's market for its emerging days too.
	if r := get("1260"); r.fs != 3000 || r.source != "finmind" {
		t.Fatal("an emerging stock was zeroed", r)
	}
	if r := get("6805"); r.fb != 4000 || r.source != "finmind" {
		t.Fatal("a stock was zeroed before its listing", r)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM institutional WHERE symbol='9999'`).Scan(&count)
	if count != 0 {
		t.Fatal("a security the site does not list was added")
	}
	var evidence string
	s.DB.QueryRow(ctx, `SELECT payload->>'replaced_source' FROM raw_data WHERE source='official_check' AND symbol='3665' AND date='2026-06-10'`).Scan(&evidence)
	if evidence != "finmind" {
		t.Fatal("no evidence of the replaced row", evidence)
	}
	// 2026-06-10 and the nineteen open days after it are computed again.
	var first, last string
	s.DB.QueryRow(ctx, `SELECT min(c.date)::text,max(c.date)::text FROM calendar c WHERE market='all' AND NOT EXISTS(SELECT 1 FROM foreign_trust_rank_days d WHERE d.date=c.date)`).Scan(&first, &last)
	s.DB.QueryRow(ctx, `SELECT count(*) FROM calendar c WHERE market='all' AND NOT EXISTS(SELECT 1 FROM foreign_trust_rank_days d WHERE d.date=c.date)`).Scan(&count)
	if first != "2026-06-10" || last != "2026-07-07" || count != 20 {
		t.Fatal("rank days", first, last, count)
	}

	// The provider's import keeps the exchanges' figures.
	if err := w.saveDataset(ctx, "3665", "institutions", []map[string]any{
		{"stock_id": "3665", "date": "2026-06-10", "name": "Foreign_Investor", "buy": 567000, "sell": 392000},
		{"stock_id": "3665", "date": "2026-06-10", "name": "Investment_Trust", "buy": 109000, "sell": 54000},
		{"stock_id": "3665", "date": "2026-06-10", "name": "Dealer_self", "buy": 74000, "sell": 12000},
		{"stock_id": "3665", "date": "2026-06-10", "name": "Dealer_Hedging", "buy": 171000, "sell": 14000},
	}); err != nil {
		t.Fatal(err)
	}
	if r := get("3665"); r != (row{source: "official_check"}) {
		t.Fatal("the provider undid the check", r)
	}

	// Without the TPEx report (before 2014-12) a stock missing from the TWSE
	// report may be an OTC stock: nothing is zeroed.
	tpexOK, tpex = false, nil
	if _, err := s.DB.Exec(ctx, `INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision) VALUES
 ('3324','2013-02-20',1000,0,0,0,0,0,'finmind',1)`); err != nil {
		t.Fatal(err)
	}
	if res, err := w.reconcileInstitutions(ctx, "2013-02-20", map[string]provider.InstitutionFlow{"2330": {}}, true, nil, false, institutionCheckMaxAbsent); err != nil || res.Zeroed != 0 {
		t.Fatal(res, err)
	}

	// A stock counts as listed only on or after the exchange's listing date:
	// 3081 was emerging on 2015-06-10, 3665 listed; 2471's listing date is
	// unknown, and 2303's delisting (for the test) leaves it unknown too.
	if _, err := s.DB.Exec(ctx, `INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision) VALUES('2471','2015-06-10',5000,0,0,0,0,0,'finmind',1),('2303','2015-06-10',7000,0,0,0,0,0,'finmind',1);
 INSERT INTO instrument_events(symbol,kind,start_date,observed_on,source,source_key,reason) VALUES('2303','delisting','2015-01-05','2026-11-05','test','2303','測試下市')`); err != nil {
		t.Fatal(err)
	}
	if res, err := w.reconcileInstitutions(ctx, "2015-06-10", map[string]provider.InstitutionFlow{"2330": {}}, true, map[string]provider.InstitutionFlow{"3324": {}}, true, institutionCheckMaxAbsent); err != nil || res.Zeroed != 1 || res.Unverified != 2 {
		t.Fatal(res, err)
	}
	var kept int64
	s.DB.QueryRow(ctx, `SELECT foreign_buy FROM institutional WHERE symbol='3081' AND date='2015-06-10'`).Scan(&kept)
	if kept != 10000 {
		t.Fatal("a then-emerging stock was zeroed")
	}

	// A day on which the reports leave out many stocks with trading is not
	// changed.
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market) SELECT 'X'||n,'測試','twse' FROM generate_series(1,41) n;
 INSERT INTO instrument_events(symbol,kind,start_date,observed_on,source,source_key,reason) SELECT 'X'||n,'listing','2020-01-02','2026-11-05','twse-companies','X'||n,'官方公司掛牌日期' FROM generate_series(1,41) n;
 INSERT INTO prices(symbol,date,volume,market,source,revision) SELECT 'X'||n,'2026-06-11',1000,'twse','test',1 FROM generate_series(1,41) n;
 INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision)
 SELECT 'X'||n,'2026-06-11',1000,0,0,0,0,0,'finmind',1 FROM generate_series(1,41) n`); err != nil {
		t.Fatal(err)
	}
	if _, err := w.reconcileInstitutions(ctx, "2026-06-11", twse, true, map[string]provider.InstitutionFlow{"3324": {}}, true, institutionCheckMaxAbsent); err == nil {
		t.Fatal("an incomplete report was trusted")
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM institutional WHERE date='2026-06-11' AND source<>'finmind'`).Scan(&count)
	if count != 0 {
		t.Fatal("a refused day was changed", count)
	}

	// A refused day that other evidence shows complete is checked by hand
	// with a wider limit, and the job's failed item takes the outcome.
	if _, err := s.DB.Exec(ctx, `INSERT INTO job_items(job_id,dataset,start_date,end_date,state,message) VALUES($1,'institutions','2026-06-11','2026-06-11','failed','官方日報沒列出本站 41 檔有法人買賣的股票')`, id); err != nil {
		t.Fatal(err)
	}
	s.DB.Exec(ctx, `UPDATE jobs SET failed=1 WHERE id=$1`, id)
	tpex, tpexOK = map[string]provider.InstitutionFlow{"3324": {}}, true
	if _, err := CheckInstitutionDay(ctx, s, "2026-06-11", 30); err == nil {
		t.Fatal("a limit below the job's")
	}
	if _, err := CheckInstitutionDay(ctx, s, "2026-06-11", 40); err == nil {
		t.Fatal("the job's limit still refuses the day")
	}
	msg, err := CheckInstitutionDay(ctx, s, "2026-06-11", 60)
	if err != nil || !strings.Contains(msg, "歸零 41 筆") || !strings.Contains(msg, "放寬為 60 檔") {
		t.Fatal(msg, err)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM institutional WHERE date='2026-06-11' AND symbol LIKE 'X%' AND source='official_check'`).Scan(&count)
	var state string
	var failed int
	s.DB.QueryRow(ctx, `SELECT i.state,j.failed FROM job_items i JOIN jobs j ON j.id=i.job_id WHERE i.job_id=$1 AND i.start_date='2026-06-11'`, id).Scan(&state, &failed)
	if count != 41 || state != "fetched" || failed != 0 {
		t.Fatal("hand check", count, state, failed)
	}
}

// The whole history is checked once; afterwards each finished post-close
// queues the check of its last ten days.
func TestScheduleInstitutionCheck(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	if err := w.scheduleInstitutionCheck(ctx); err != nil {
		t.Fatal(err)
	}
	var count int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs`).Scan(&count)
	if count != 0 {
		t.Fatal("queued before any post-close finished")
	}
	if _, err := s.DB.Exec(ctx, `INSERT INTO postclose_days(day,starts_at,finished_at) VALUES('2026-12-10',now(),now())`); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := w.scheduleInstitutionCheck(ctx); err != nil {
			t.Fatal(err)
		}
	}
	var start, end string
	s.DB.QueryRow(ctx, `SELECT count(*),min(params->>'start'),max(params->>'end') FROM jobs WHERE kind='official' AND params->>'purpose'=$1`, InstitutionCheckPurpose).Scan(&count, &start, &end)
	if count != 1 || start != "2012-05-02" || end != "2026-12-10" {
		t.Fatal(count, start, end)
	}
	if _, err := s.DB.Exec(ctx, `INSERT INTO postclose_days(day,starts_at,finished_at) VALUES('2026-12-11',now(),now())`); err != nil {
		t.Fatal(err)
	}
	if err := w.scheduleInstitutionCheck(ctx); err != nil {
		t.Fatal(err)
	}
	s.DB.QueryRow(ctx, `SELECT count(*),max(params->>'start'),max(params->>'end') FROM jobs WHERE kind='official' AND params->>'purpose'=$1`, InstitutionCheckPurpose).Scan(&count, &start, &end)
	if count != 2 || start != "2026-12-01" || end != "2026-12-11" {
		t.Fatal(count, start, end)
	}
	// Checked before the rule of 2026-12-30: the site's days once more, though
	// the newest one is covered.
	if _, err := s.DB.Exec(ctx, `UPDATE jobs SET params=params-'profile'`); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := w.scheduleInstitutionCheck(ctx); err != nil {
			t.Fatal(err)
		}
	}
	s.DB.QueryRow(ctx, `SELECT count(*),max(params->>'start') FILTER (WHERE params->>'profile'='unlisted-zero'),max(params->>'end') FROM jobs WHERE kind='official' AND params->>'purpose'=$1`, InstitutionCheckPurpose).Scan(&count, &start, &end)
	if count != 3 || start != "2021-08-02" || end != "2026-12-11" {
		t.Fatal("the rule's own check", count, start, end)
	}
}

// Neither the provider nor the reports have a row for a stock the institutions
// left alone. It is one of zeros only when that is sure (user, 2026-12-27).
func TestInstitutionZeros(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	// 1101..1110 trade with the institutions. Without them: 1203 with a few
	// lots, 0099 an ETF, 1204 with a price row and no volume. 1205 has no price
	// row, 6805 was emerging then, 2471's listing is unknown, 2303 was delisted
	// before and 1260 is emerging. The foreign holding of 1206 changes every
	// day and that of 1207 is not known: neither tells of the institutions.
	exec(`INSERT INTO instruments(symbol,name,market,kind) SELECT s,s,CASE s WHEN '1260' THEN 'emerging' ELSE 'twse' END,CASE s WHEN '0099' THEN 'etf' ELSE 'stock' END FROM unnest(array['1101','1102','1103','1104','1105','1106','1107','1108','1109','1110','1203','0099','1204','1205','1206','1207','6805','2471','2303','1260']) s;
 INSERT INTO instrument_events(symbol,kind,start_date,observed_on,source,source_key,reason) SELECT symbol,'listing',CASE symbol WHEN '6805' THEN '2026-07-01' ELSE '2000-01-04' END::date,'2026-11-05',CASE symbol WHEN '0099' THEN 'isin-etf-listing' ELSE 'twse-companies' END,symbol,'官方公司掛牌日期' FROM instruments WHERE symbol NOT IN ('2471','1260');
 INSERT INTO instrument_events(symbol,kind,start_date,observed_on,source,source_key,reason) VALUES('2303','delisting','2015-01-05','2026-11-05','test','2303','測試下市');
 INSERT INTO prices(symbol,date,volume,market,source,revision) SELECT symbol,d,CASE symbol WHEN '1204' THEN 0 ELSE 4000 END,market,'test',1 FROM instruments,unnest(array['2026-06-08','2026-06-09','2026-06-10','2026-06-11','2026-06-12']::date[]) d WHERE symbol<>'1205';
 INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision) SELECT symbol,date,1000,0,0,0,0,0,'finmind',1 FROM prices WHERE symbol BETWEEN '1101' AND '1110';
 INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES('1101','2026-06-05',4000,'twse','test',1);
 INSERT INTO raw_data(source,dataset,symbol,date,payload,revision) SELECT 'finmind','shares',symbol,d::date,jsonb_build_array(jsonb_build_object('ForeignInvestmentShares',CASE symbol WHEN '1206' THEN extract(day FROM d)*1000 ELSE 7000 END)),1 FROM instruments,generate_series('2026-06-05'::date,'2026-06-12'::date,interval '1 day') d WHERE symbol<>'1207';
 INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d::date,true,'test' FROM generate_series('2026-06-08'::date,'2026-06-12'::date,interval '1 day') d;
 INSERT INTO foreign_trust_rank_days(date,signature,row_count,computed_at) SELECT date,'x',1,now() FROM calendar`)
	list := func(without ...string) map[string]provider.InstitutionFlow {
		out := map[string]provider.InstitutionFlow{}
		for n := 1101; n <= 1110; n++ {
			if symbol := strconv.Itoa(n); !slices.Contains(without, symbol) {
				out[symbol] = provider.InstitutionFlow{ForeignBuy: 1000}
			}
		}
		return out
	}
	other := map[string]provider.InstitutionFlow{"9999": {}}
	zeros := func(date string) string {
		t.Helper()
		var list string
		if err := s.DB.QueryRow(ctx, `SELECT COALESCE(string_agg(symbol,',' ORDER BY symbol),'') FROM institutional WHERE date=$1::date AND source='official_check' AND foreign_buy+foreign_sell+trust_buy+trust_sell+dealer_buy+dealer_sell=0`, date).Scan(&list); err != nil {
			t.Fatal(err)
		}
		return list
	}
	check := func(date string, twse, tpex map[string]provider.InstitutionFlow, tpexOK bool) institutionCheckResult {
		t.Helper()
		r, err := w.reconcileInstitutions(ctx, date, twse, true, tpex, tpexOK, institutionCheckMaxAbsent)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	// One report alone does not tell which stocks had none.
	if r := check("2026-06-10", list(), nil, false); r.changed() != 0 || zeros("2026-06-10") != "" {
		t.Fatal(r, zeros("2026-06-10"))
	}
	r := check("2026-06-10", list(), other, true)
	if r.Empty != 5 || r.changed() != 5 || r.Doubt != "" || zeros("2026-06-10") != "0099,1203,1204,1206,1207" {
		t.Fatal(r, zeros("2026-06-10"))
	}
	if msg := r.message(true, true); msg != "已依官方日報核對：修正 0 筆、歸零 0 筆、補上 0 筆、補齊自營商 0 筆；當天沒有法人買賣的 5 檔記為 0" {
		t.Fatal(msg)
	}
	// 外投本比 already counts such a day as zero: nothing to compute again.
	var count int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM foreign_trust_rank_days`).Scan(&count)
	if count != 5 {
		t.Fatal("rank days were dropped", count)
	}
	if r = check("2026-06-10", list(), other, true); r.changed() != 0 {
		t.Fatal("not settled", r)
	}
	// The exchange lists the stock after all.
	late := list()
	late["1203"] = provider.InstitutionFlow{TrustBuy: 2000}
	if r = check("2026-06-10", late, other, true); r.Fixed != 1 || zeros("2026-06-10") != "0099,1204,1206,1207" {
		t.Fatal(r, zeros("2026-06-10"))
	}
	// A report cut short: 7 of the 17 stocks that traded.
	exec(`DELETE FROM institutional WHERE date='2026-06-11' AND symbol>'1107'`)
	if r = check("2026-06-11", list("1108", "1109", "1110"), other, true); r.Empty != 0 || zeros("2026-06-11") != "" || !strings.Contains(r.message(true, true), "先不記為 0：日報列出的檔數太少") {
		t.Fatal(r, zeros("2026-06-11"))
	}
	// A stock the site has trading of is missing from the reports: they are
	// believed over the provider, but the day's blanks wait until the sources
	// agree.
	if r = check("2026-06-12", list("1110"), other, true); r.Zeroed != 1 || r.Empty != 0 || zeros("2026-06-12") != "1110" || !strings.Contains(r.Doubt, "兩個來源不一致") {
		t.Fatal(r, zeros("2026-06-12"))
	}
	if r = check("2026-06-12", list("1110"), other, true); r.Empty != 5 || zeros("2026-06-12") != "0099,1110,1203,1204,1206,1207" {
		t.Fatal(r, zeros("2026-06-12"))
	}
	// The provider's rows are still coming: only one source would speak.
	exec(`DELETE FROM institutional WHERE date='2026-06-09' AND symbol>'1108'`)
	if r = check("2026-06-09", list(), other, true); r.Added != 2 || r.Empty != 0 || zeros("2026-06-09") != "" || !strings.Contains(r.Doubt, "還沒到齊（8／10 檔）") {
		t.Fatal(r, zeros("2026-06-09"))
	}

	// The days of the past: the reports are read again, nothing is changed,
	// and what is sure is written from the file at once.
	exec(`DELETE FROM institutional WHERE source='official_check' OR date='2026-06-08' AND symbol='1110'`)
	var file bytes.Buffer
	asked := []string{}
	read := func(_ context.Context, day time.Time) (map[string]provider.InstitutionFlow, bool, map[string]provider.InstitutionFlow, bool, error) {
		date := day.Format(time.DateOnly)
		asked = append(asked, date)
		return map[string]map[string]provider.InstitutionFlow{"2026-06-08": list(), "2026-06-09": list(), "2026-06-10": late, "2026-06-11": list("1108", "1109", "1110"), "2026-06-12": list("1110")}[date], true, other, date != "2026-06-09", nil
	}
	if err := VerifyInstitutionZeros(ctx, s, "2026-06-08", "2026-06-30", map[string]bool{"2026-06-12": true}, &file, read); err != nil {
		t.Fatal(err)
	}
	if strings.Join(asked, ",") != "2026-06-11,2026-06-10,2026-06-09,2026-06-08" || zeros("2026-06-10") != "" || strings.Count(file.String(), "\n") != 4 ||
		!strings.Contains(file.String(), `{"date":"2026-06-10","twse":11,"tpex":1,"blanks":["0099","1204","1206","1207"],"unknown":3}`) {
		t.Fatal(asked, file.String())
	}
	days, doubtful, filled, err := ApplyInstitutionZeros(ctx, s, bytes.NewReader(file.Bytes()))
	if err != nil || days != 2 || doubtful != 2 || filled != 9 || zeros("2026-06-10") != "0099,1204,1206,1207" || zeros("2026-06-08") != "0099,1203,1204,1206,1207" || zeros("2026-06-09") != "" || zeros("2026-06-11") != "" {
		t.Fatal(days, doubtful, filled, err, zeros("2026-06-10"), zeros("2026-06-08"))
	}

	// 2471 was delisted since, so its listing date is not known; the exchange
	// gave it price limits that day, so it was listed. 1260, on the emerging
	// market, is not one of the day's even if a record gives it some.
	exec(`INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockPriceLimit','2471','2026-06-10','x','{"limit_up":11,"limit_down":9}',1),
 ('TaiwanStockPriceLimit','1260','2026-06-10','x','{"limit_up":11,"limit_down":9}',1),('TaiwanStockPriceLimit','2471','2026-06-08','x','{"limit_up":0,"limit_down":0}',1)`)
	if r = check("2026-06-10", late, other, true); r.Empty != 1 || zeros("2026-06-10") != "0099,1204,1206,1207,2471" {
		t.Fatal(r, zeros("2026-06-10"))
	}
	if r = check("2026-06-08", list(), other, true); r.Empty != 0 || zeros("2026-06-08") != "0099,1203,1204,1206,1207" {
		t.Fatal(r, zeros("2026-06-08"))
	}
	// Without limits on 06-08 it was not yet listed, or its trading resumed
	// that day: it did if it had limits the time before.
	exec(`INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockPriceLimit','2471','2026-05-20','x','{"limit_up":0,"limit_down":0}',1)`)
	if r = check("2026-06-08", list(), other, true); r.Empty != 0 {
		t.Fatal(r, zeros("2026-06-08"))
	}
	exec(`UPDATE dataset_records SET payload='{"limit_up":12,"limit_down":10}' WHERE symbol='2471' AND date='2026-05-20'`)
	if r = check("2026-06-08", list(), other, true); r.Empty != 1 || zeros("2026-06-08") != "0099,1203,1204,1206,1207,2471" {
		t.Fatal(r, zeros("2026-06-08"))
	}
	// Or, before the limits' first day, if the institutions had traded it.
	exec(`DELETE FROM institutional WHERE symbol='2471' AND date='2026-06-08'; DELETE FROM dataset_records WHERE symbol='2471' AND date='2026-05-20'`)
	if r = check("2026-06-08", list(), other, true); r.Empty != 0 {
		t.Fatal(r, zeros("2026-06-08"))
	}
	exec(`INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision) VALUES('2471','2026-05-20',1000,0,0,0,0,0,'finmind',1)`)
	if r = check("2026-06-08", list(), other, true); r.Empty != 1 || zeros("2026-06-08") != "0099,1203,1204,1206,1207,2471" {
		t.Fatal(r, zeros("2026-06-08"))
	}
}

// The newest day is checked by itself as soon as its foreign holdings are in, and again
// with the ten days once the post-close is over.
func TestScheduleInstitutionCheckOfTheEvening(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	exec := func(sql string) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	jobs := func() string {
		t.Helper()
		var list string
		if err := s.DB.QueryRow(ctx, `SELECT COALESCE(string_agg((CURRENT_DATE-(params->>'start')::date)||'>'||(CURRENT_DATE-(params->>'end')::date),' ' ORDER BY id),'') FROM jobs WHERE kind='official' AND (params->>'end')::date>'2020-01-02'`).Scan(&list); err != nil {
			t.Fatal(err)
		}
		return list
	}
	check := func(want string) {
		t.Helper()
		for range 2 {
			if err := w.scheduleInstitutionCheck(ctx); err != nil {
				t.Fatal(err)
			}
		}
		if got := jobs(); got != want {
			t.Fatalf("%q, want %q", got, want)
		}
	}
	exec(`INSERT INTO instruments(symbol,name,market) VALUES('2330','台積電','twse');
 INSERT INTO jobs(kind,params,state) VALUES('official','{"purpose":"institution-check","start":"2012-05-02","end":"2020-01-02","profile":"unlisted-zero"}','completed');
 INSERT INTO postclose_days(day,starts_at) VALUES(CURRENT_DATE,now());
 INSERT INTO dataset_schedule_runs(dataset,target_date,due_at,state) VALUES('TaiwanStockInstitutionalInvestorsBuySell',CURRENT_DATE,now(),'completed'),('TaiwanStockShareholding',CURRENT_DATE,now(),'running')`)
	check("")
	exec(`UPDATE dataset_schedule_runs SET state='completed',finished_at=now()`)
	check("") // its rows are not there
	exec(`INSERT INTO institutional(symbol,date,foreign_buy,source,revision) VALUES('2330',CURRENT_DATE,1,'finmind',1)`)
	check("0>0")
	exec(`UPDATE postclose_days SET finished_at=now()`)
	check("0>0 10>0")
}
