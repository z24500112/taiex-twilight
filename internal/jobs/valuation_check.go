package jobs

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/provider"
)

// ValuationCheckPurpose is the official job that looks in 櫃買中心's daily list
// for the 本益比, 股價淨值比 and 殖利率 the site's source has none of. What the
// list has is saved; a day it leaves the stock out is one without published
// figures (valuation_unpublished), on which a backtest's condition on one does
// not hold and the stock is not entered.
const ValuationCheckPurpose = "valuation-check"

// valuationSymbols are the stocks the user has agreed to this for
// (2026-12-30): 中光電投控, set up in September 2026, and 竣邦-KY, listed in
// November 2023. Any other stock's missing figure stops a backtest as before.
var valuationSymbols = []string{"3718", "4442"}

const valuationDataset = "TaiwanStockPER"

const valuationFirst = "2021-11-04"

const valuationCheckSource = "tpex_valuations"

// valuationList reads the list of a day; tests replace it.
var valuationList = func(ctx context.Context, o *provider.Official, day time.Time) (map[string]provider.Valuation, bool, error) {
	return o.TPExValuations(ctx, day)
}

// valuationMoved reads the stocks of 證交所's list of a day; tests replace it.
var valuationMoved = func(ctx context.Context, o *provider.Official, day time.Time) (map[string]bool, error) {
	return o.TWSEValuationCodes(ctx, day)
}

// valuationMissing are the stocks' days up to $3 without a 本益比 that the
// list has not been asked about.
const valuationMissing = `SELECT p.symbol,p.date FROM prices p WHERE p.symbol=ANY($1) AND p.date BETWEEN $2::date AND $3::date AND p.market='tpex' AND p.volume>0
 AND NOT EXISTS(SELECT 1 FROM dataset_records r WHERE r.dataset='` + valuationDataset + `' AND r.symbol=p.symbol AND r.date=p.date)
 AND NOT EXISTS(SELECT 1 FROM valuation_unpublished u WHERE u.symbol=p.symbol AND u.date=p.date)`

// scheduleValuationCheck queues the days there are, up to the last one the
// source's own figures are in for, and those left over an hour later.
func (w *Worker) scheduleValuationCheck(ctx context.Context) error {
	var start, end *time.Time
	if err := w.S.DB.QueryRow(ctx, `SELECT min(m.date),max(m.date) FROM (`+valuationMissing+`) m
 WHERE NOT EXISTS(SELECT 1 FROM jobs WHERE kind='official' AND params->>'purpose'=$4 AND (state NOT IN ('completed','completed_with_errors') OR updated_at>now()-interval '1 hour'))`,
		valuationSymbols, valuationFirst, w.valuationLast(ctx), ValuationCheckPurpose).Scan(&start, &end); err != nil || start == nil {
		return err
	}
	_, err := w.S.Queue(ctx, "official", Params{Purpose: ValuationCheckPurpose, Start: start.Format(time.DateOnly), End: end.Format(time.DateOnly)}, nil)
	return err
}

func (w *Worker) valuationLast(ctx context.Context) *time.Time {
	var last *time.Time
	w.S.DB.QueryRow(ctx, `SELECT max(target_date) FROM dataset_schedule_runs WHERE dataset=$1 AND state IN ('completed','completed_with_errors')`, valuationDataset).Scan(&last)
	return last
}

func (w *Worker) valuationCheckStep(ctx context.Context, j job) error {
	if !j.Prepared {
		if j.Params.Start == "" || j.Params.End == "" {
			return fmt.Errorf("本益比核對必須指定起訖日期")
		}
		return pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) SELECT $4,m.symbol,'`+valuationDataset+`',m.date,m.date FROM (`+valuationMissing+`) m ON CONFLICT DO NOTHING`, valuationSymbols, j.Params.Start, j.Params.End, j.ID); err != nil {
				return err
			}
			_, err := tx.Exec(ctx, `UPDATE jobs SET checkpoint='{"prepared":true}',total=(SELECT count(*) FROM job_items WHERE job_id=$1),state='queued',message='逐日核對櫃買中心的本益比日報' WHERE id=$1 AND state='running'`, j.ID)
			return err
		})
	}
	var id int64
	var symbol, date string
	var attempts int
	err := w.S.DB.QueryRow(ctx, `SELECT id,symbol,start_date::text,attempts FROM job_items WHERE job_id=$1 AND state IN `+sequentialItemStates+` ORDER BY start_date DESC,id LIMIT 1`, j.ID).Scan(&id, &symbol, &date, &attempts)
	if errors.Is(err, pgx.ErrNoRows) {
		return w.finish(ctx, j)
	}
	if err != nil {
		return err
	}
	if _, err = w.S.DB.Exec(ctx, "UPDATE job_items SET state='running',attempts=attempts+1 WHERE id=$1", id); err != nil {
		return err
	}
	w.S.DB.Exec(ctx, "UPDATE jobs SET message=$2,updated_at=now() WHERE id=$1", j.ID, "本益比官方核對 · "+symbol+" "+date)
	day, err := time.Parse(time.DateOnly, date)
	if err != nil {
		return err
	}
	official := provider.NewOfficialWithStore(w.S)
	official.HTTP.Timeout = 30 * time.Second
	list, ok, err := valuationList(ctx, official, day)
	var message string
	found := 0
	if err == nil {
		found, message, err = w.saveValuation(ctx, symbol, date, list, ok, func() (map[string]bool, error) { return valuationMoved(ctx, official, day) })
	}
	if err != nil {
		if attempts >= 2 {
			return w.itemSourceResult(ctx, j, id, symbol, valuationDataset, date, date, "failed", 0, err.Error(), valuationCheckSource)
		}
		w.S.DB.Exec(ctx, "UPDATE job_items SET state='pending' WHERE id=$1", id)
		return err
	}
	return w.itemSourceResult(ctx, j, id, symbol, valuationDataset, date, date, "fetched", found, message, valuationCheckSource)
}

// saveValuation keeps what the list says of the stock. A list without a stock
// the site has the day's 本益比 of is not whole, and tells nothing, unless
// 證交所's has it: one about to be listed there is on its list some days before
// (6472 from 2023-12-19, listed on 12-22).
func (w *Worker) saveValuation(ctx context.Context, symbol, date string, list map[string]provider.Valuation, ok bool, moved func() (map[string]bool, error)) (int, string, error) {
	if !ok {
		return 0, "", fmt.Errorf("櫃買中心還沒有 %s 的本益比日報", date)
	}
	if v, has := list[symbol]; has {
		_, err := w.S.DB.Exec(ctx, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT $1,$2,$3::date,'tpex',jsonb_build_object('date',$3::text,'stock_id',$2::text,'PER',$4::float8,'PBR',$5::float8,'dividend_yield',$6::float8,'source','tpex'),$7
 WHERE NOT EXISTS(SELECT 1 FROM dataset_records WHERE dataset=$1 AND symbol=$2 AND date=$3::date)`, valuationDataset, symbol, date, v.PER, v.PBR, v.Yield, time.Now().UnixMicro())
		return 1, "已依櫃買中心日報補上本益比、股價淨值比與殖利率", err
	}
	rows, err := w.S.DB.Query(ctx, `SELECT p.symbol FROM prices p JOIN dataset_records r ON r.dataset=$1 AND r.symbol=p.symbol AND r.date=p.date WHERE p.date=$2::date AND p.market='tpex'`, valuationDataset, date)
	if err != nil {
		return 0, "", err
	}
	held, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return 0, "", err
	}
	stray := []string{}
	for _, s := range held {
		if _, has := list[s]; !has {
			stray = append(stray, s)
		}
	}
	if len(stray) > 0 {
		twse, err := moved()
		if err != nil {
			return 0, "", err
		}
		if twse[symbol] {
			return 0, "", fmt.Errorf("%s 列在證交所的本益比日報，不能當作沒有公布", symbol)
		}
		stray = slices.DeleteFunc(stray, func(s string) bool { return twse[s] })
	}
	if len(held) == 0 || len(stray) > 0 {
		return 0, "", fmt.Errorf("櫃買中心本益比日報可能不完整：本站有 %d 檔的資料，日報沒列 %d 檔（%s）", len(held), len(stray), sample(stray, 5))
	}
	_, err = w.S.DB.Exec(ctx, `INSERT INTO valuation_unpublished(symbol,date,listed) VALUES($1,$2::date,$3) ON CONFLICT(symbol,date) DO UPDATE SET listed=excluded.listed,checked_at=now()`, symbol, date, len(list))
	return 0, fmt.Sprintf("櫃買中心當天的日報列了 %d 檔，沒有這一檔：官方沒有公布本益比、股價淨值比與殖利率", len(list)), err
}
