package jobs

import (
	"context"
	"errors"
	"testing"
	"time"
	"twstock/internal/quality"
	"twstock/internal/store"
)

func TestRepeatedTradingGapsVerifyEvidenceAndReuseChecks(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	_, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market) SELECT code,code,'emerging' FROM unnest(ARRAY['4738','2330','1234','7777','5555','9999'])code;
 INSERT INTO jobs(id,kind,params,state,total,next_run) VALUES(800,'datasets','{"purpose":"release-repair"}','waiting',10,now()+interval '1 week');
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,state,retry_kind,attempts,next_run) SELECT 800,s,ds,d::date,d::date,'pending','publication',n,now()+interval '7 days'
 FROM (VALUES('4738','2026-11-26','TaiwanStockBrokerDailyConcentration',6),('4738','2026-11-27','TaiwanStockPrice',2),
 ('4738','2026-12-07','TaiwanStockBrokerDailyConcentration',2),('4738','2026-11-30','TaiwanStockShareholding',3),
 ('4738','2026-11-30','TaiwanStockTradingDailyReport',3),('2330','2026-11-26','TaiwanStockBrokerDailyConcentration',3),
 ('1234','2026-11-26','TaiwanStockBrokerDailyConcentration',3),('7777','2026-11-26','TaiwanStockPrice',1),
 ('5555','2026-11-26','TaiwanStockBrokerDailyConcentration',3),('9999','2026-11-26','TaiwanStockBrokerDailyConcentration',3))r(s,d,ds,n);
 INSERT INTO prices(symbol,date,source,revision,market,volume) VALUES('2330','2026-11-26','test',1,'emerging',500);
 INSERT INTO broker_branch_days(symbol,date,row_count,revision) VALUES('9999','2026-11-26',1,1)`)
	if err != nil {
		t.Fatal(err)
	}
	calls := map[string]int{}
	lookup := func(ctx context.Context, s *store.Store, market, symbol string, month, now time.Time, days []time.Time) error {
		calls[symbol]++
		if symbol == "5555" {
			return errors.New("來源暫停服務")
		}
		if symbol != "4738" {
			return nil
		}
		start, resume := "2026-11-26", "2026-12-07"
		return quality.SaveEvent(ctx, s, quality.Event{Symbol: symbol, Kind: "suspension", Start: &start, Resume: &resume, Observed: "2026-12-02", Source: "exchange-trading-notice", Key: "test-4738", Reason: "減資換發股票停止買賣", Evidence: map[string]any{"stop_through": "2026-12-04"}})
	}
	for i := 0; i < 2; i++ {
		if err = w.checkTradingGaps(ctx, lookup); err != nil {
			t.Fatal(err)
		}
	}
	if calls["4738"] != 2 || calls["1234"] != 1 || calls["5555"] != 1 || len(calls) != 3 {
		t.Fatal(calls)
	}
	var stopped, waiting, traded, unknown, sourceErr, ids, done int
	err = s.DB.QueryRow(ctx, `SELECT count(*) FILTER(WHERE state='skipped' AND message LIKE '%減資%'),
 count(*) FILTER(WHERE state='pending' AND next_run>now()+interval '6 days'),count(*) FILTER(WHERE message LIKE '當日已有成交%'),
 count(*) FILTER(WHERE message LIKE '已核對%'),count(*) FILTER(WHERE message LIKE '官方公告查核尚未%'),
 (SELECT count(*) FROM jobs WHERE id>=800),(SELECT done FROM jobs WHERE id=800) FROM job_items WHERE job_id=800`).Scan(&stopped, &waiting, &traded, &unknown, &sourceErr, &ids, &done)
	if err != nil || stopped != 3 || waiting != 7 || traded != 2 || unknown != 2 || sourceErr != 1 || ids != 1 || done != 3 {
		t.Fatal(stopped, waiting, traded, unknown, sourceErr, ids, done, err)
	}

	if _, err = s.DB.Exec(ctx, `UPDATE instruments SET listed_on='2026-12-01' WHERE symbol='2330'`); err != nil {
		t.Fatal(err)
	}
	var tradedPrice, missingBroker, knownStop string
	if err = s.DB.QueryRow(ctx, `SELECT postclose_gap_evidence('TaiwanStockPrice','2330','2026-11-26'),postclose_gap_evidence('TaiwanStockBrokerDailyConcentration','2330','2026-11-26'),postclose_gap_evidence('TaiwanStockTradingDailyReport','4738','2026-11-30')`).Scan(&tradedPrice, &missingBroker, &knownStop); err != nil || tradedPrice != "fetched" || missingBroker != "" || knownStop != "skipped" {
		t.Fatal(tradedPrice, missingBroker, knownStop, err)
	}
}
