package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/provider"
)

// RevenueCheckPurpose is the official job that reads MOPS's tables of a
// month's revenues and saves what the site has none of: the source has a
// company's from about its listing on, while the tables have those of the
// emerging market as well, and beside each month's the same month's of the
// year before. A figure the site has is left as it is.
const RevenueCheckPurpose = "revenue-check"

const revenueDataset = "TaiwanStockMonthRevenue"

// revenueCheckFirst is the month whose growth is the first one a backtest
// from the site's first day reads.
const revenueCheckFirst = "2021-10-01"

const revenueCheckSource = "mops_revenue"

// revenueTable reads one of provider.MOPSRevenueBoards; tests replace it.
var revenueTable = func(ctx context.Context, o *provider.Official, board string, year, month int) (map[string]provider.MonthRevenue, error) {
	return o.MOPSRevenue(ctx, board, year, month)
}

// scheduleRevenueCheck queues the months not read yet. A month's revenues are
// due by the tenth of the next one; its tables are read from the sixteenth on.
func (w *Worker) scheduleRevenueCheck(ctx context.Context, now time.Time) error {
	last := time.Date(now.Year(), now.Month()-1, 1, 0, 0, 0, 0, time.UTC)
	if now.Day() < 16 {
		last = last.AddDate(0, -1, 0)
	}
	var start, end *time.Time
	if err := w.S.DB.QueryRow(ctx, `SELECT min(m)::date,max(m)::date FROM generate_series($1::date,$2::date,interval '1 month') m
 WHERE NOT EXISTS(SELECT 1 FROM revenue_months r WHERE r.month=m::date)
 AND NOT EXISTS(SELECT 1 FROM jobs WHERE kind='official' AND params->>'purpose'=$3 AND (state NOT IN ('completed','completed_with_errors') OR updated_at>now()-interval '6 hours'))`,
		revenueCheckFirst, last.Format(time.DateOnly), RevenueCheckPurpose).Scan(&start, &end); err != nil || start == nil {
		return err
	}
	_, err := w.S.Queue(ctx, "official", Params{Purpose: RevenueCheckPurpose, Start: start.Format(time.DateOnly), End: end.Format(time.DateOnly)}, nil)
	return err
}

func (w *Worker) revenueCheckStep(ctx context.Context, j job) error {
	if !j.Prepared {
		if j.Params.Start == "" || j.Params.End == "" {
			return fmt.Errorf("月營收核對必須指定起訖月份")
		}
		return pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, `INSERT INTO job_items(job_id,dataset,start_date,end_date) SELECT $3,'`+revenueDataset+`',m::date,(m+interval '1 month')::date-1
 FROM generate_series($1::date,$2::date,interval '1 month') m WHERE NOT EXISTS(SELECT 1 FROM revenue_months r WHERE r.month=m::date) ON CONFLICT DO NOTHING`, j.Params.Start, j.Params.End, j.ID); err != nil {
				return err
			}
			_, err := tx.Exec(ctx, `UPDATE jobs SET checkpoint='{"prepared":true}',total=(SELECT count(*) FROM job_items WHERE job_id=$1),state='queued',message='讀取公開資訊觀測站的月營收彙總表' WHERE id=$1 AND state='running'`, j.ID)
			return err
		})
	}
	// The oldest first: a month's own table is what the company stated then,
	// before the next year's gives the same month beside its own.
	var id int64
	var start, end string
	var attempts int
	err := w.S.DB.QueryRow(ctx, `SELECT id,start_date::text,end_date::text,attempts FROM job_items WHERE job_id=$1 AND state IN `+sequentialItemStates+` ORDER BY start_date,id LIMIT 1`, j.ID).Scan(&id, &start, &end, &attempts)
	if errors.Is(err, pgx.ErrNoRows) {
		return w.finish(ctx, j)
	}
	if err != nil {
		return err
	}
	if _, err = w.S.DB.Exec(ctx, "UPDATE job_items SET state='running',attempts=attempts+1 WHERE id=$1", id); err != nil {
		return err
	}
	w.S.DB.Exec(ctx, "UPDATE jobs SET message=$2,updated_at=now() WHERE id=$1", j.ID, "月營收官方核對 · "+start[:7])
	month, err := time.Parse(time.DateOnly, start)
	if err != nil {
		return err
	}
	official := provider.NewOfficialWithStore(w.S)
	official.HTTP.Timeout = 60 * time.Second
	stated := map[string]provider.MonthRevenue{}
	for _, board := range provider.MOPSRevenueBoards {
		var table map[string]provider.MonthRevenue
		if table, err = revenueTable(ctx, official, board, month.Year(), int(month.Month())); err != nil {
			break
		}
		if len(table) == 0 && board != "rotc/1" {
			err = fmt.Errorf("觀測站 %s 的月營收彙總表是空的（%s）", start[:7], board)
			break
		}
		for symbol, revenue := range table {
			stated[symbol] = revenue
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(mopsPagePause):
		}
	}
	filled := 0
	if err == nil {
		filled, err = w.saveRevenues(ctx, month, stated)
	}
	if err != nil {
		if attempts >= 2 {
			return w.itemSourceResult(ctx, j, id, "", revenueDataset, start, end, "failed", 0, err.Error(), revenueCheckSource)
		}
		w.S.DB.Exec(ctx, "UPDATE job_items SET state='pending' WHERE id=$1", id)
		return err
	}
	return w.itemSourceResult(ctx, j, id, "", revenueDataset, start, end, "fetched", filled, fmt.Sprintf("官方列出 %d 家公司的營收，補上本站沒有的 %d 筆", len(stated), filled), revenueCheckSource)
}

// saveRevenues saves the months of revenue the tables of month have and the
// site lacks. Of a month before it a 0 is no statement of the company: the
// tables have one where it had not begun yet. The tables are not taken when
// they and the site differ on more than one company in twenty.
func (w *Worker) saveRevenues(ctx context.Context, month time.Time, stated map[string]provider.MonthRevenue) (filled int, err error) {
	rows, err := w.S.DB.Query(ctx, `SELECT DISTINCT ON (symbol) symbol,(payload->>'revenue')::float8 FROM dataset_records WHERE dataset='`+revenueDataset+`' AND date=$1::date AND jsonb_typeof(payload->'revenue')='number' ORDER BY symbol,revision DESC`, month.AddDate(0, 1, 0).Format(time.DateOnly))
	if err != nil {
		return 0, err
	}
	compared, differing := 0, 0
	var symbol string
	var revenue float64
	if _, err = pgx.ForEachRow(rows, []any{&symbol, &revenue}, func() error {
		if s, ok := stated[symbol]; ok && s.Month != nil {
			compared++
			if math.Abs(*s.Month-revenue) > 1000 {
				differing++
			}
		}
		return nil
	}); err != nil {
		return 0, err
	}
	if len(stated) == 0 || differing*20 > compared {
		return 0, fmt.Errorf("觀測站 %s 的月營收彙總表和本站相差太多：比對 %d 家，%d 家不同", month.Format("2006-01"), compared, differing)
	}
	type figure struct {
		Symbol  string  `json:"symbol"`
		Year    int     `json:"year"`
		Month   int     `json:"month"`
		Date    string  `json:"date"`
		Revenue float64 `json:"revenue"`
	}
	figures := []figure{}
	for symbol, s := range stated {
		for back, amount := range map[int]*float64{0: s.Month, 1: s.Previous, 12: s.LastYear} {
			if amount == nil || back > 0 && *amount == 0 {
				continue
			}
			of := month.AddDate(0, -back, 0)
			figures = append(figures, figure{symbol, of.Year(), int(of.Month()), of.AddDate(0, 1, 0).Format(time.DateOnly), *amount})
		}
	}
	encoded, err := json.Marshal(figures)
	if err != nil {
		return 0, err
	}
	err = pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
 SELECT '`+revenueDataset+`',f.symbol,f.date,'mops',jsonb_build_object('date',f.date::text,'stock_id',f.symbol,'country','Taiwan','revenue',f.revenue,'revenue_year',f.year,'revenue_month',f.month,'create_time','','source','mops'),$2
 FROM jsonb_to_recordset($1::jsonb) f(symbol text,year int,month int,date date,revenue numeric) JOIN instruments i ON i.symbol=f.symbol AND i.kind='stock'
 WHERE NOT EXISTS(SELECT 1 FROM dataset_records r WHERE r.dataset='`+revenueDataset+`' AND r.symbol=f.symbol AND r.date=f.date) ON CONFLICT DO NOTHING`, encoded, time.Now().UnixMicro())
		if err != nil {
			return err
		}
		filled = int(tag.RowsAffected())
		_, err = tx.Exec(ctx, `INSERT INTO revenue_months(month,companies,filled) VALUES($1::date,$2,$3) ON CONFLICT(month) DO UPDATE SET companies=excluded.companies,filled=revenue_months.filled+excluded.filled,checked_at=now()`, month.Format(time.DateOnly), len(stated), filled)
		return err
	})
	return filled, err
}
