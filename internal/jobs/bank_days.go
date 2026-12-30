package jobs

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

// 八大行庫: FinMind adds up the branches of the eight state-owned banks from
// each stock's whole branch report, and has no row for a stock none of them
// traded. The same reports are here, and give its figures to the share (all
// 7,089 stock-days of 2021-12-14, 2022-08-10, 2024-06-18 and 2026-12-24), so a
// stock-day without a row whose report is whole gets one from them: zeros
// where none of the branches is in it (user, 2026-12-30). A day FinMind has
// none of, as 2023-01-11, is filled the same way.

// bankBranches are the first characters of the banks' branch codes: 合庫,
// 土銀, 臺銀, 台企銀, 彰銀, 第一金, 兆豐 (703 is 致和證券's) and 華南永昌.
var bankBranches = []string{"102", "103", "104", "111", "123", "538", "700", "701", "702", "704",
	"930", "931", "932", "933", "934", "935", "936", "937", "938", "939"}

const bankDataset = "TaiwanStockGovernmentBankBuySell"

// bankDaysFirst is the first day of the dataset on the site.
const bankDaysFirst = "2021-11-04"

// syncBankDays fills the days not done yet, the newest first, for as long as
// budget lasts. A day is done over while stocks lack their branch report: the
// last week's every hour, an older one twice a day, as reports still come in.
// The day itself waits for the banks' own figures and the reports.
func (w *Worker) syncBankDays(ctx context.Context, now time.Time, budget time.Duration) error {
	until := time.Now().Add(budget)
	rows, err := w.S.DB.Query(ctx, `SELECT d.date::text FROM (SELECT DISTINCT date FROM calendar WHERE is_open AND date BETWEEN $1::date AND $2::date) d
 LEFT JOIN bank_days b ON b.date=d.date
 WHERE (d.date<$2::date OR EXISTS(SELECT 1 FROM broker_branch_days k WHERE k.date=d.date AND k.symbol='2330') AND EXISTS(SELECT 1 FROM dataset_schedule_runs r WHERE r.dataset=$3 AND r.target_date=d.date AND r.state IN ('completed','completed_with_errors')))
 AND (b.date IS NULL OR b.missing>0 AND b.checked_at<now()-CASE WHEN d.date>=$2::date-7 THEN interval '1 hour' ELSE interval '12 hours' END)
 ORDER BY d.date DESC`, bankDaysFirst, now.Format(time.DateOnly), bankDataset)
	if err != nil {
		return err
	}
	days, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	for _, day := range days {
		if err = w.fillBankDay(ctx, day); err != nil || time.Now().After(until) {
			return err
		}
	}
	return nil
}

func (w *Worker) fillBankDay(ctx context.Context, day string) error {
	return pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		// 主力 is the fifteen branches that bought the most, net, and the
		// fifteen that sold the most. A stock-day the source has none of gets
		// it from its branch report, where that has come from elsewhere: they
		// agree to the share on all 7,217 stock-days of 2022-04-20,
		// 2024-06-18 and 2026-12-24. The day itself waits for the source.
		if _, err := tx.Exec(ctx, `WITH m AS MATERIALIZED (SELECT p.symbol,p.date FROM prices p JOIN instruments i ON i.symbol=p.symbol AND i.kind IN ('stock','etf')
  WHERE p.date=$1::date AND p.date<CURRENT_DATE-2 AND p.market IN ('twse','tpex') AND p.volume>0 AND NOT EXISTS(SELECT 1 FROM broker_daily b WHERE b.symbol=p.symbol AND b.date=p.date))
 INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision)
 SELECT m.symbol,m.date,COALESCE(c.buy,0)::bigint,COALESCE(c.sell,0)::bigint,15,'branches',$2
 FROM m CROSS JOIN LATERAL (SELECT sum(r.net) FILTER (WHERE r.b<=15 AND r.net>0) buy,-sum(r.net) FILTER (WHERE r.s<=15 AND r.net<0) sell
  FROM (SELECT n.net,row_number() OVER (ORDER BY n.net DESC) b,row_number() OVER (ORDER BY n.net) s
   FROM (SELECT e.buy-e.sell net FROM effective_broker_branch_daily e WHERE e.symbol=m.symbol AND e.date=$1::date) n) r) c
 WHERE EXISTS(SELECT 1 FROM effective_broker_branch_days k WHERE k.symbol=m.symbol AND k.date=$1::date) ON CONFLICT DO NOTHING`, day, time.Now().UnixMicro()); err != nil {
			return err
		}
		// The few stocks without a row first, then the branches of each: the
		// whole day's branches together take fifty times as long.
		tag, err := tx.Exec(ctx, `WITH m AS MATERIALIZED (SELECT p.symbol,p.date FROM prices p JOIN instruments i ON i.symbol=p.symbol AND i.kind IN ('stock','etf')
  WHERE p.date=$1::date AND p.market IN ('twse','tpex') AND p.volume>0
  AND NOT EXISTS(SELECT 1 FROM dataset_records r WHERE r.dataset=$2 AND r.symbol=p.symbol AND r.date=p.date))
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
 SELECT $2,m.symbol,m.date,'branches',jsonb_build_object('date',m.date::text,'stock_id',m.symbol,'bank_name','八大官股','buy',COALESCE(c.buy,0),'sell',COALESCE(c.sell,0),'source','branches'),$4
 FROM m CROSS JOIN LATERAL (SELECT sum(e.buy) FILTER (WHERE left(e.branch_id,3)=ANY($3)) buy,sum(e.sell) FILTER (WHERE left(e.branch_id,3)=ANY($3)) sell
  FROM effective_broker_branch_daily e WHERE e.symbol=m.symbol AND e.date=$1::date) c
 WHERE EXISTS(SELECT 1 FROM effective_broker_branch_days k WHERE k.symbol=m.symbol AND k.date=$1::date) ON CONFLICT DO NOTHING`, day, bankDataset, bankBranches, time.Now().UnixMicro())
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO bank_days(date,filled,missing) SELECT $1::date,$2,count(*) FROM prices p JOIN instruments i ON i.symbol=p.symbol AND i.kind IN ('stock','etf')
 WHERE p.date=$1::date AND p.market IN ('twse','tpex') AND p.volume>0 AND p.close>0 AND NOT EXISTS(SELECT 1 FROM dataset_records r WHERE r.dataset=$3 AND r.symbol=p.symbol AND r.date=p.date)
 ON CONFLICT(date) DO UPDATE SET filled=bank_days.filled+excluded.filled,missing=excluded.missing,checked_at=now()`, day, tag.RowsAffected(), bankDataset)
		return err
	})
}
