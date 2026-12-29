package jobs

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/provider"
)

// MarginCheckPurpose is the official job that reads the exchanges' lists of
// the securities with margin trading, day by day, against the site's margin
// balances. A listed stock in neither list could not be traded on margin that
// day: its balances are 0, not missing (user, 2026-12-30). margin_days keeps
// the days the two agree on.
const MarginCheckPurpose = "margin-check"

// marginCheckFirst is the first day of the site's margin balances.
const marginCheckFirst = "2021-11-04"

const marginCheckSource = "official_check"

// marginLists reads the two lists of a day; tests replace it.
var marginLists = func(ctx context.Context, o *provider.Official, day time.Time) (twse map[string]bool, twseOK bool, tpex map[string]bool, tpexOK bool, err error) {
	if twse, twseOK, err = o.Margins(ctx, "twse", day); err != nil {
		return
	}
	tpex, tpexOK, err = o.Margins(ctx, "tpex", day)
	return
}

// marginCheckDays are the days from $1 to $2 with margin balances that no
// check has settled, or whose balances were not all in when it did.
const marginCheckDays = `SELECT d.date FROM (SELECT DISTINCT date FROM calendar WHERE is_open AND date BETWEEN $1::date AND $2::date) d
 WHERE EXISTS(SELECT 1 FROM dataset_records r WHERE r.dataset='TaiwanStockMarginPurchaseShortSale' AND r.symbol='2330' AND r.date=d.date)
 AND NOT EXISTS(SELECT 1 FROM margin_days m WHERE m.date=d.date AND cardinality(m.gaps)=0)`

// scheduleMarginCheck queues every day once, and each new day as soon as its
// balances are in.
func (w *Worker) scheduleMarginCheck(ctx context.Context) error {
	var last *time.Time
	var queued, covered bool
	if err := w.S.DB.QueryRow(ctx, `SELECT d.day,EXISTS(SELECT 1 FROM jobs WHERE kind='official' AND params->>'purpose'=$1),
 EXISTS(SELECT 1 FROM jobs WHERE kind='official' AND params->>'purpose'=$1 AND (params->>'end')::date>=d.day)
 FROM (SELECT max(target_date) AS day FROM dataset_schedule_runs WHERE dataset='TaiwanStockMarginPurchaseShortSale' AND state IN ('completed','completed_with_errors')) d`,
		MarginCheckPurpose).Scan(&last, &queued, &covered); err != nil || last == nil || covered {
		return err
	}
	start, end := marginCheckFirst, last.Format(time.DateOnly)
	if queued {
		start = last.AddDate(0, 0, -10).Format(time.DateOnly)
	}
	_, err := w.S.Queue(ctx, "official", Params{Purpose: MarginCheckPurpose, Start: start, End: end}, nil)
	return err
}

func (w *Worker) marginCheckStep(ctx context.Context, j job) error {
	if !j.Prepared {
		if j.Params.Start == "" || j.Params.End == "" {
			return fmt.Errorf("融資融券清單核對必須指定起訖日期")
		}
		return pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, `INSERT INTO job_items(job_id,dataset,start_date,end_date) SELECT $3,'margin-list',x.date,x.date FROM (`+marginCheckDays+`) x ON CONFLICT DO NOTHING`, j.Params.Start, j.Params.End, j.ID); err != nil {
				return err
			}
			_, err := tx.Exec(ctx, `UPDATE jobs SET checkpoint='{"prepared":true}',total=(SELECT count(*) FROM job_items WHERE job_id=$1),state='queued',message='逐日核對證交所與櫃買中心的融資融券清單' WHERE id=$1 AND state='running'`, j.ID)
			return err
		})
	}
	var id int64
	var date string
	var attempts int
	err := w.S.DB.QueryRow(ctx, `SELECT id,start_date::text,attempts FROM job_items WHERE job_id=$1 AND state IN `+sequentialItemStates+` ORDER BY start_date DESC,id LIMIT 1`, j.ID).Scan(&id, &date, &attempts)
	if errors.Is(err, pgx.ErrNoRows) {
		return w.finish(ctx, j)
	}
	if err != nil {
		return err
	}
	if _, err = w.S.DB.Exec(ctx, "UPDATE job_items SET state='running',attempts=attempts+1 WHERE id=$1", id); err != nil {
		return err
	}
	w.S.DB.Exec(ctx, "UPDATE jobs SET message=$2,updated_at=now() WHERE id=$1", j.ID, "融資融券清單官方核對 · "+date)
	day, err := time.Parse(time.DateOnly, date)
	if err != nil {
		return err
	}
	official := provider.NewOfficialWithStore(w.S)
	official.HTTP.Timeout = 30 * time.Second
	twse, twseOK, tpex, tpexOK, err := marginLists(ctx, official, day)
	var message string
	if err == nil {
		message, err = w.reconcileMargins(ctx, date, twse, twseOK, tpex, tpexOK)
	}
	if err != nil {
		if attempts >= 2 {
			return w.itemSourceResult(ctx, j, id, "", "margin-list", date, date, "failed", 0, err.Error(), marginCheckSource)
		}
		w.S.DB.Exec(ctx, "UPDATE job_items SET state='pending' WHERE id=$1", id)
		return err
	}
	return w.itemSourceResult(ctx, j, id, "", "margin-list", date, date, "fetched", len(twse)+len(tpex), message, marginCheckSource)
}

// reconcileMargins settles a day when both lists are there and hold every
// stock the site has a balance of; the listed ones it has none of are kept as
// the day's gaps.
func (w *Worker) reconcileMargins(ctx context.Context, date string, twse map[string]bool, twseOK bool, tpex map[string]bool, tpexOK bool) (string, error) {
	if !twseOK || !tpexOK {
		return "這一天沒有兩份融資融券清單，未核對", nil
	}
	rows, err := w.S.DB.Query(ctx, `SELECT p.symbol,EXISTS(SELECT 1 FROM dataset_records r WHERE r.dataset='TaiwanStockMarginPurchaseShortSale' AND r.symbol=p.symbol AND r.date=p.date)
 FROM prices p JOIN instruments i ON i.symbol=p.symbol AND i.kind IN ('stock','etf') WHERE p.date=$1::date AND p.market IN ('twse','tpex')`, date)
	if err != nil {
		return "", err
	}
	gaps, stray, held, none := []string{}, []string{}, 0, 0
	var symbol string
	var have bool
	if _, err = pgx.ForEachRow(rows, []any{&symbol, &have}, func() error {
		listed := twse[symbol] || tpex[symbol]
		switch {
		case have && !listed:
			stray = append(stray, symbol)
		case have:
			held++
		case listed:
			gaps = append(gaps, symbol)
		default:
			none++
		}
		return nil
	}); err != nil {
		return "", err
	}
	if len(stray) > 0 || held == 0 {
		sort.Strings(stray)
		return fmt.Sprintf("清單可能不完整：本站有 %d 檔的融資融券資料，清單卻沒列（%s），這一天不採用", len(stray), sample(stray, 5)), nil
	}
	sort.Strings(gaps)
	if _, err = w.S.DB.Exec(ctx, `INSERT INTO margin_days(date,twse,tpex,gaps) VALUES($1::date,$2,$3,$4)
 ON CONFLICT(date) DO UPDATE SET twse=excluded.twse,tpex=excluded.tpex,gaps=excluded.gaps,checked_at=now()`, date, len(twse), len(tpex), gaps); err != nil {
		return "", err
	}
	message := fmt.Sprintf("兩份清單共 %d 檔，本站都有對應資料；沒列的 %d 檔當天不能融資融券，餘額為 0", len(twse)+len(tpex), none)
	if len(gaps) > 0 {
		message = fmt.Sprintf("清單有列、本站還沒有資料的 %d 檔（%s），等資料到齊再核對；沒列的 %d 檔當天不能融資融券，餘額為 0", len(gaps), sample(gaps, 5), none)
	}
	return message, nil
}

// sample names the first n of a list, and how many there are when more.
func sample(list []string, n int) string {
	if len(list) <= n {
		return strings.Join(list, "、")
	}
	return strings.Join(list[:n], "、") + fmt.Sprintf(" 等 %d 檔", len(list))
}
