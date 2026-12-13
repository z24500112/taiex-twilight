package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"twstock/internal/research"
)

// A multi-day screening run reads each stock once (research.ScreenLoader):
// every date must load exactly as a screen of that date alone loads it,
// whatever the fields, the engine version and the stock's listing.
func TestScreenLoaderMatchesSingleDayLoads(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on,delisted_on) VALUES
	('2330','讀取驗收','twse','stock','2000-01-01',NULL),('6182','新上市','tpex','stock','2026-10-05',NULL),
	('1101','下市','twse','stock','2000-01-01','2026-10-28'),('0050','ETF','twse','etf','2000-01-01',NULL);
 INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-04-01'::date,'2026-11-06','1 day')d;
 INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision)
 SELECT i.symbol,c.date,100+5*sin(n/7.0),104+5*sin(n/7.0),96+5*sin(n/7.0),100+5*sin(n/5.0)+n/50.0,1000+n*3,100000+n,round((sin(n/5.0))::numeric,2),i.market,'test',1+n%3
 FROM instruments i CROSS JOIN (SELECT date,row_number() OVER (ORDER BY date) n FROM calendar WHERE is_open) c
 WHERE c.date>=i.listed_on AND (i.delisted_on IS NULL OR c.date<i.delisted_on) AND NOT (i.symbol='2330' AND c.date IN ('2026-10-14','2026-10-15'));
 UPDATE prices SET close=0 WHERE symbol='2330' AND date='2026-10-20';
 UPDATE prices SET source='finmind',volume=0,amount=0 WHERE symbol='2330' AND date='2026-10-22';
 INSERT INTO raw_data(source,dataset,symbol,date,payload,revision) VALUES('finmind','prices','2330','2026-10-22',
	'[{"stock_id":"2330","date":"2026-10-22","Trading_Volume":0,"Trading_money":0,"Trading_turnover":0}]',5);
 INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision)
 SELECT symbol,date,1500+(extract(doy from date)::int%7)*100,1400,500+(extract(doy from date)::int%5)*80,600,30,20,'test',2 FROM prices;
 INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision)
 SELECT symbol,date,2000+(extract(doy from date)::int%9)*50,1900,15,'test',2 FROM prices WHERE NOT (symbol='2330' AND date='2026-10-22');
 INSERT INTO shares(symbol,date,issued,source,revision) VALUES('2330','2026-04-01',1000123,'test',3),('2330','2026-10-21',2000123,'test',4),
	('6182','2026-10-05',500000,'test',3),('1101','2026-04-01',700000,'test',3),('0050','2026-04-01',900000,'test',3);
 INSERT INTO broker_branch_days(symbol,date,row_count,revision) SELECT symbol,date,2,3+(extract(doy from date)::int%4) FROM prices WHERE date>='2026-07-01';
 INSERT INTO broker_branch_daily(symbol,date,branch_id,name,buy,sell,revision) SELECT symbol,date,'A','買方',2000,0,3 FROM broker_branch_days
	UNION ALL SELECT symbol,date,'a','賣方',0,500+(extract(doy from date)::int%6)*10,3 FROM broker_branch_days;
 INSERT INTO foreign_trust_ranks(symbol,date,issued,lots1,lots5,lots10,lots20,ratio1,ratio5,ratio10,ratio20,rank1,rank5,rank10,rank20)
 SELECT symbol,date,1000123,10,50,100,200,0.1,0.5,1,2,1,2,3,4 FROM prices WHERE symbol IN ('2330','6182') AND date>='2026-09-01' AND date<>'2026-10-30';
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
 SELECT 'TaiwanStockMarginPurchaseShortSale',symbol,date,'0',jsonb_build_object('MarginPurchaseTodayBalance',1000+extract(doy from date)::int,'ShortSaleTodayBalance',200,
	'MarginPurchaseBuy',30,'MarginPurchaseSell',20,'ShortSaleBuy',5,'ShortSaleSell',6),7 FROM prices
 UNION ALL SELECT 'TaiwanStockPER',symbol,date,'0',jsonb_build_object('PER',15+extract(doy from date)::int%5,'PBR',2.1,'dividend_yield',3.2),7 FROM prices
 UNION ALL SELECT 'TaiwanStockHoldingSharesPer',symbol,date,level,jsonb_build_object('HoldingSharesLevel',level,'people',100,'percent',pct,'unit',1000*pct),8
	FROM prices CROSS JOIN (VALUES('400,001-600,000',20.5),('1,000,001以上',40.25),('total',100)) l(level,pct) WHERE extract(isodow from date)=5
 UNION ALL SELECT 'TaiwanStockMonthRevenue',symbol,(date_trunc('month',date)+interval '9 days')::date,'0',
	jsonb_build_object('revenue',1000000+extract(month from date)::int*1000,'revenue_year',extract(year from date)::int,'revenue_month',extract(month from date)::int),9
	FROM prices WHERE extract(day from date)=1 OR date=(SELECT min(date) FROM prices p WHERE p.symbol=prices.symbol AND date_trunc('month',p.date)=date_trunc('month',prices.date))
 ON CONFLICT DO NOTHING;
 INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
 SELECT dataset,symbol,date,record_key,date+time '18:00',date+1+time '09:00','https://mops.twse.com.tw/','{"test_fixture":true}',revision
 FROM dataset_records WHERE dataset='TaiwanStockMonthRevenue';
 INSERT INTO instrument_events(symbol,kind,start_date,resume_date,observed_on,source,source_key,reason)
 VALUES('2330','suspension','2026-10-14','2026-10-16','2026-10-14','test','suspension','fixture');`)

	all := research.Condition{Op: "and"}
	finite := research.Condition{Op: "and"}
	recursive := map[string]bool{"ema": true, "k": true, "d": true, "dif": true, "osc": true, "macd_signal": true, "rsi": true, "atr": true,
		"foreign_days": true, "trust_days": true, "dealer_days": true, "broker_days": true}
	for _, field := range research.Fields {
		if !field.Implemented {
			continue
		}
		c := research.Condition{Op: "gt", Left: research.Operand{Field: field.ID}, Right: research.Operand{Value: 0.}}
		all.Children = append(all.Children, c)
		if !recursive[field.ID] {
			finite.Children = append(finite.Children, c)
		}
	}
	// Every engine version reads all fields; the finite windows are counted
	// back over price rows, which the versions read alike.
	versions := []string{research.EngineVersion, research.LegacyHornEngineVersion, research.WholeChipEngineVersion, research.VolumeEngineVersion,
		research.IntervalEngineVersion, research.HolderEngineVersion, research.ChipEngineVersion, research.LegacyEngineVersion}
	definitions := []struct {
		name      string
		condition research.Condition
		versions  []string
	}{{"all", all, versions}, {"finite", finite, versions[:2]},
		{"close", research.Condition{Op: "gt", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 0.}}, versions[:1]}}
	rows, err := f.app.S.DB.Query(ctx, `SELECT date::text FROM calendar WHERE is_open AND date BETWEEN '2026-10-19' AND '2026-11-06' ORDER BY date`)
	if err != nil {
		t.Fatal(err)
	}
	dates := []string{}
	for rows.Next() {
		var d string
		rows.Scan(&d)
		dates = append(dates, d)
	}
	rows.Close()
	stocks := []research.Instrument{{Symbol: "2330", Market: "twse", Kind: "stock"}, {Symbol: "6182", Market: "tpex", Kind: "stock", Listed: "2026-10-05"},
		{Symbol: "1101", Market: "twse", Kind: "stock", Delisted: "2026-10-28"}, {Symbol: "0050", Market: "twse", Kind: "etf"}}
	compared := 0
	for _, def := range definitions {
		name := def.name
		screen := research.DefaultScreen()
		screen.Condition = def.condition
		d := screen.Research()
		for _, version := range def.versions {
			for _, inst := range stocks {
				loader := research.NewScreenLoader(f.app.S, inst.Symbol, dates[len(dates)-1])
				for i, date := range dates {
					// The released versions on every fourth date: they are slow to read.
					if version != research.EngineVersion && i%4 != 0 {
						continue
					}
					want, wantErr := research.LoadScreenVersion(ctx, f.app.S, d, inst, date, version)
					got, gotErr := loader.Load(ctx, d, inst, date, version)
					if fmt.Sprint(wantErr) != fmt.Sprint(gotErr) {
						t.Fatalf("%s %s %s %s: %v != %v", name, version, inst.Symbol, date, gotErr, wantErr)
					}
					a, _ := json.Marshal(want)
					b, _ := json.Marshal(got)
					if !bytes.Equal(a, b) {
						t.Fatalf("%s %s %s %s: the run's load differs from the day's at %s", name, version, inst.Symbol, date, firstDifference(a, b))
					}
					compared++
				}
			}
		}
	}
	// Each stock: the current version on every date of three definitions, and
	// eight released versions' runs on every fourth date.
	if quarter := (len(dates) + 3) / 4; compared != len(stocks)*(3*len(dates)+8*quarter) || len(dates) < 14 {
		t.Fatal(compared, len(dates))
	}

	// A result keeps its sources as a summary, and the summary written into a
	// result stored whole is the same.
	screen := research.DefaultScreen()
	screen.Condition = all
	input, err := research.LoadScreenVersion(ctx, f.app.S, screen.Research(), stocks[0], "2026-11-06", research.EngineVersion)
	if err != nil {
		t.Fatal(err)
	}
	kinds := map[string]bool{}
	for _, src := range input.Sources {
		switch {
		case src["available_at"] != nil:
			kinds["publication"] = true
		case src["record_key"] != nil:
			kinds["record"] = true
		case src["dates"] != nil:
			kinds["dates"] = true
		case src["dataset"] == "broker_interval":
			kinds["branches"] = true
		case src["dataset"] == "institution_daily_lots":
			kinds["lots"] = true
		}
	}
	if len(kinds) != 5 {
		t.Fatal("the fixture should hold every kind of source", kinds)
	}
	payload := research.ScreenEvaluate(screen, input, "2026-11-06")
	summary, _ := json.Marshal(payload["sources"])
	whole, _ := json.Marshal(input.Sources)
	if len(summary)*20 > len(whole) {
		t.Fatal("the summary is not much smaller", len(summary), len(whole))
	}
	f.sql(t, `INSERT INTO jobs(kind,state,params) VALUES('screening','completed','{}')`)
	f.sql(t, `INSERT INTO screening_runs(user_id,job_id,requested_date,date,definition,engine_version,revision)
		SELECT 1,max(id),'2026-11-06','2026-11-06',$2,$1,1 FROM jobs`, research.EngineVersion, screen)
	f.sql(t, `INSERT INTO screening_run_days(run_id,date,universe) SELECT max(id),'2026-11-06','[]' FROM screening_runs`)
	full := map[string]any{"status": "matched", "sources": json.RawMessage(whole), "revisions": payload["revisions"]}
	f.sql(t, `INSERT INTO screening_results(run_id,date,symbol,status,payload) SELECT max(id),'2026-11-06','2330','matched',$1 FROM screening_runs`, full)
	f.sql(t, `INSERT INTO screening_results(run_id,date,symbol,status,payload) SELECT max(id),'2026-11-06','2331','matched',$1 FROM screening_runs`, payload)
	reports := 0
	if err = research.CompactScreeningSources(ctx, f.app.S, func(run int64, date string, n int64) {
		if n != 1 {
			t.Error("only the whole result is rewritten", n)
		}
		reports++
	}); err != nil || reports != 1 {
		t.Fatal(err, reports)
	}
	var same, untouched bool
	if err = f.app.S.DB.QueryRow(ctx, `SELECT (SELECT payload->'sources'=$1::jsonb FROM screening_results WHERE symbol='2330'),
		(SELECT payload->'sources'=$1::jsonb FROM screening_results WHERE symbol='2331')`, string(summary)).Scan(&same, &untouched); err != nil || !same || !untouched {
		t.Fatal(err, same, untouched)
	}
	// The run's definition screened both ways on every day agrees.
	var runID int64
	if err = f.app.S.DB.QueryRow(ctx, `SELECT max(id) FROM screening_runs`).Scan(&runID); err != nil {
		t.Fatal(err)
	}
	report, err := research.CompareScreenRun(ctx, f.app.S, runID, "2026-10-19", "2026-11-06", 4, nil)
	if err != nil || report["differ"] != 0 || report["compared"] != report["results"] || report["results"].(int) < 30 {
		t.Fatal(err, report)
	}
	if err = research.CompactScreeningSources(ctx, f.app.S, func(_ int64, _ string, n int64) {
		if n != 0 {
			t.Error("compacted twice")
		}
	}); err != nil {
		t.Fatal(err)
	}
}

// firstDifference is the path of the first value two JSON documents differ in.
func firstDifference(a, b []byte) string {
	var x, y any
	json.Unmarshal(a, &x)
	json.Unmarshal(b, &y)
	var walk func(path string, x, y any) string
	walk = func(path string, x, y any) string {
		switch xv := x.(type) {
		case map[string]any:
			yv, ok := y.(map[string]any)
			if !ok {
				return path
			}
			for k := range xv {
				if p := walk(path+"."+k, xv[k], yv[k]); p != "" {
					return p
				}
			}
			for k := range yv {
				if _, ok := xv[k]; !ok {
					return path + "." + k
				}
			}
		case []any:
			yv, ok := y.([]any)
			if !ok || len(xv) != len(yv) {
				return fmt.Sprintf("%s (length %d != %v)", path, len(xv), len(yv))
			}
			for i := range xv {
				if p := walk(fmt.Sprintf("%s[%d]", path, i), xv[i], yv[i]); p != "" {
					return p
				}
			}
		default:
			if fmt.Sprint(x) != fmt.Sprint(y) {
				return fmt.Sprintf("%s (%v != %v)", path, x, y)
			}
		}
		return ""
	}
	return walk("", x, y)
}
