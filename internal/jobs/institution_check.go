package jobs

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/foreigntrust"
	"twstock/internal/provider"
	"twstock/internal/store"
)

// InstitutionCheckPurpose is the official job that checks every stored day of
// the institutions' buying and selling against the exchanges' own daily
// reports (證交所 T86, 櫃買中心三大法人買賣明細) and keeps the exchanges'
// figures. The provider's rows are wrong on some days: on 2026-06-10, when
// 3665 did not trade at all, it repeats the stock's figures of 2017-12-18.
const InstitutionCheckPurpose = "institution-check"

// institutionCheckFirst is the first day of the TWSE report.
const institutionCheckFirst = "2012-05-02"

// institutionCheckMaxAbsent stops a day on which more stocks with
// institutional trading are missing from both reports than a bad row or two
// explains: the reports themselves may be incomplete then.
const institutionCheckMaxAbsent = 40

// institutionCheckSource marks a row the reports leave out: the institutions
// traded none of it that day.
const institutionCheckSource = "official_check"

// institutionListingSources hold the exchanges' own listing dates: the TWSE
// and TPEx company lists for stocks, the TWSE ISIN register and listing
// notices for ETFs. A row counts as listed only on or after such a date with
// no delisting since. The provider also has the institutions' trading on the
// emerging market (興櫃), which neither report covers, and neither the
// market of the site's daily prices nor an instrument's listing date tells
// a stock's emerging days: both come from today's listing (6805 was emerging
// until 2023-11-09, yet its prices of 2023 say twse; 6875's listing date is
// the day it joined the emerging market).
var institutionListingSources = []string{"twse-companies", "tpex-companies", "isin-etf-listing", "twse-etf-historical-listing"}

type institutionCheckResult struct {
	Fixed, Zeroed, Added, Filled int
	// Empty stocks had no row and are sure to have had no institutional
	// trading: a row of zeros was written for them.
	Empty int
	// Doubt is why nothing was said of the day's stocks without a row.
	Doubt string
	// Unverified rows have trading and are in neither report, of a stock
	// not known to have been on an exchange that day, nor known not to.
	Unverified int
}

func (r institutionCheckResult) changed() int {
	return r.Fixed + r.Zeroed + r.Added + r.Filled + r.Empty
}

// institutionReports reads the two reports of a day; tests replace it.
var institutionReports = func(ctx context.Context, o *provider.Official, day time.Time) (twse map[string]provider.InstitutionFlow, twseOK bool, tpex map[string]provider.InstitutionFlow, tpexOK bool, err error) {
	if twse, twseOK, err = o.Institutions(ctx, "twse", day); err != nil {
		return
	}
	tpex, tpexOK, err = o.Institutions(ctx, "tpex", day)
	return
}

// scheduleInstitutionCheck queues the check of the whole history once, and
// after each finished post-close the check of its last ten days, which also
// takes in the provider's late corrections. The newest day alone is checked
// before that, as soon as its foreign holdings are in (21:14): only they make
// sure of the stocks the institutions left alone (institutionBlanks).
func (w *Worker) scheduleInstitutionCheck(ctx context.Context) error {
	var fresh string
	err := w.S.DB.QueryRow(ctx, `SELECT r.target_date::text FROM dataset_schedule_runs r WHERE r.dataset='TaiwanStockShareholding'
 AND r.state IN ('completed','completed_with_errors') AND r.target_date>=CURRENT_DATE-3 AND EXISTS(SELECT 1 FROM institutional n WHERE n.date=r.target_date)
 AND EXISTS(SELECT 1 FROM jobs WHERE kind='official' AND params->>'purpose'=$1)
 AND NOT EXISTS(SELECT 1 FROM jobs WHERE kind='official' AND params->>'purpose'=$1 AND (params->>'end')::date>=r.target_date)
 ORDER BY r.target_date DESC LIMIT 1`, InstitutionCheckPurpose).Scan(&fresh)
	if err == nil {
		_, err = w.S.Queue(ctx, "official", Params{Purpose: InstitutionCheckPurpose, Start: fresh, End: fresh}, nil)
		return err
	}
	if err != pgx.ErrNoRows {
		return err
	}
	var last *time.Time
	var queued, recheck, covered bool
	if err := w.S.DB.QueryRow(ctx, `SELECT (SELECT max(day) FROM postclose_days WHERE finished_at IS NOT NULL),
 EXISTS(SELECT 1 FROM jobs WHERE kind='official' AND params->>'purpose'=$1),
 NOT EXISTS(SELECT 1 FROM jobs WHERE kind='official' AND params->>'purpose'=$1 AND params->>'profile'=$2),
 EXISTS(SELECT 1 FROM jobs WHERE kind='official' AND params->>'purpose'=$1 AND params->>'start'<params->>'end' AND (params->>'end')::date>=(SELECT max(day) FROM postclose_days WHERE finished_at IS NOT NULL))`,
		InstitutionCheckPurpose, institutionZerosProfile).Scan(&last, &queued, &recheck, &covered); err != nil || last == nil {
		return err
	}
	end := last.Format(time.DateOnly)
	start := last.AddDate(0, 0, -10).Format(time.DateOnly)
	if !queued {
		start = institutionCheckFirst
	} else if !recheck && covered {
		return nil
	}
	profile := ""
	if recheck {
		profile = institutionZerosProfile
		if queued {
			start = institutionZerosFirst
		}
	}
	_, err = w.S.Queue(ctx, "official", Params{Purpose: InstitutionCheckPurpose, Start: start, End: end, Profile: profile}, nil)
	return err
}

// The site's own days are read once more under the rule of 2026-12-30
// (institutionBlanks).
const (
	institutionZerosFirst   = "2021-08-02"
	institutionZerosProfile = "unlisted-zero"
)

func (w *Worker) institutionCheckStep(ctx context.Context, j job) error {
	if !j.Prepared {
		if j.Params.Start == "" || j.Params.End == "" {
			return fmt.Errorf("法人日報核對必須指定起訖日期")
		}
		tx, err := w.S.DB.Begin(ctx)
		if err != nil {
			return err
		}
		defer tx.Rollback(ctx)
		// Every day either exchange traded, and every day with stored rows.
		if _, err = tx.Exec(ctx, `INSERT INTO job_items(job_id,dataset,start_date,end_date)
 SELECT $1,'institutions',d,d FROM(SELECT date d FROM calendar WHERE is_open AND date BETWEEN $2 AND $3
 UNION SELECT DISTINCT date FROM institutional WHERE date BETWEEN $2 AND $3)x WHERE d>=$4::date
 ON CONFLICT DO NOTHING`, j.ID, j.Params.Start, j.Params.End, institutionCheckFirst); err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `UPDATE jobs SET checkpoint='{"prepared":true}',total=(SELECT count(*) FROM job_items WHERE job_id=$1),state='queued',message='逐日比對證交所與櫃買中心的三大法人日報' WHERE id=$1 AND state='running'`, j.ID); err != nil {
			return err
		}
		return tx.Commit(ctx)
	}
	var id int64
	var date string
	var attempts int
	err := w.S.DB.QueryRow(ctx, `SELECT id,start_date::text,attempts FROM job_items WHERE job_id=$1 AND state IN `+sequentialItemStates+` ORDER BY start_date DESC,id LIMIT 1`, j.ID).Scan(&id, &date, &attempts)
	if err == pgx.ErrNoRows {
		return w.finish(ctx, j)
	}
	if err != nil {
		return err
	}
	if _, err = w.S.DB.Exec(ctx, "UPDATE job_items SET state='running',attempts=attempts+1 WHERE id=$1", id); err != nil {
		return err
	}
	w.S.DB.Exec(ctx, "UPDATE jobs SET message=$2,updated_at=now() WHERE id=$1", j.ID, "三大法人日報官方核對 · "+date)
	day, err := time.Parse(time.DateOnly, date)
	if err != nil {
		return err
	}
	official := provider.NewOfficialWithStore(w.S)
	official.HTTP.Timeout = 30 * time.Second
	twse, twseOK, tpex, tpexOK, err := institutionReports(ctx, official, day)
	var result institutionCheckResult
	if err == nil {
		result, err = w.reconcileInstitutions(ctx, date, twse, twseOK, tpex, tpexOK, institutionCheckMaxAbsent)
	}
	if err != nil {
		if attempts >= 2 {
			return w.itemSourceResult(ctx, j, id, "", "institutions", date, date, "failed", 0, err.Error(), institutionCheckSource)
		}
		w.S.DB.Exec(ctx, "UPDATE job_items SET state='pending' WHERE id=$1", id)
		return err
	}
	return w.itemSourceResult(ctx, j, id, "", "institutions", date, date, "fetched", result.changed(), result.message(twseOK, tpexOK), institutionCheckSource)
}

func (r institutionCheckResult) message(twseOK, tpexOK bool) string {
	if !twseOK && !tpexOK {
		return "兩個交易所這一天都沒有法人日報，未核對"
	}
	msg := fmt.Sprintf("已依官方日報核對：修正 %d 筆、歸零 %d 筆、補上 %d 筆、補齊自營商 %d 筆", r.Fixed, r.Zeroed, r.Added, r.Filled)
	if r.Empty > 0 {
		msg += fmt.Sprintf("；當天沒有法人買賣的 %d 檔記為 0", r.Empty)
	}
	if r.Doubt != "" {
		msg += "；沒有資料的股票先不記為 0：" + r.Doubt
	}
	if r.Unverified > 0 {
		msg += fmt.Sprintf("；另有 %d 檔日報沒列、但無法確定當天是否已上市櫃，未修改", r.Unverified)
	}
	if !tpexOK {
		msg += "；這一天沒有上櫃日報（從 " + provider.TPExInstitutionsFirst + " 起），上櫃股票與官方沒列出的股票未核對"
	} else if !twseOK {
		msg += "；這一天沒有上市日報，上市股票與官方沒列出的股票未核對"
	}
	return msg
}

// CheckInstitutionDay checks one day as the job does, but zeroes up to
// maxAbsent stored rows that neither report lists: for a day the job refused
// whose reports other evidence shows complete (2019-11-22: the row counts
// of the days around it, the TWSE foreign and dealer summaries leaving the
// same stocks out, and stored rows larger than the day's whole volume). A
// failed item of the day in an institution-check job takes the outcome.
func CheckInstitutionDay(ctx context.Context, s *store.Store, date string, maxAbsent int) (string, error) {
	day, err := time.Parse(time.DateOnly, date)
	if err != nil {
		return "", fmt.Errorf("日期格式需為 YYYY-MM-DD")
	}
	if maxAbsent < institutionCheckMaxAbsent {
		return "", fmt.Errorf("上限不可低於工作的 %d 檔", institutionCheckMaxAbsent)
	}
	official := provider.NewOfficialWithStore(s)
	official.HTTP.Timeout = 30 * time.Second
	twse, twseOK, tpex, tpexOK, err := institutionReports(ctx, official, day)
	if err != nil {
		return "", err
	}
	w := Worker{S: s}
	result, err := w.reconcileInstitutions(ctx, date, twse, twseOK, tpex, tpexOK, maxAbsent)
	if err != nil {
		return "", err
	}
	msg := result.message(twseOK, tpexOK) + fmt.Sprintf("（管理者確認官方日報完整，沒列出的上限放寬為 %d 檔）", maxAbsent)
	err = pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `UPDATE job_items i SET state='fetched',row_count=$3,message=$4 FROM jobs j
 WHERE j.id=i.job_id AND j.kind='official' AND j.params->>'purpose'=$1 AND i.start_date=$2::date AND i.state='failed' RETURNING i.job_id`,
			InstitutionCheckPurpose, date, result.changed(), msg)
		if err != nil {
			return err
		}
		ids := []int64{}
		for rows.Next() {
			var id int64
			if err = rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			ids = append(ids, id)
		}
		rows.Close()
		if err = rows.Err(); err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows,message) VALUES('','institutions',$1,$1,$2,'fetched',$3,$4)
 ON CONFLICT(symbol,dataset,start_date,end_date,source) DO UPDATE SET status=excluded.status,rows=excluded.rows,message=excluded.message,checked_at=now()`,
			date, institutionCheckSource, result.changed(), msg); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE jobs SET done=(SELECT count(*) FROM job_items WHERE job_id=jobs.id AND state NOT IN ('pending','running')),
 failed=(SELECT count(*) FROM job_items WHERE job_id=jobs.id AND state='failed'),updated_at=now() WHERE id=ANY($1)`, ids)
		return err
	})
	return msg, err
}

type institutionRow struct {
	values [6]*int64
	source string
	// listed is whether the stock was on an exchange that day: "listed",
	// "other" (before its exchange listing, or emerging) or "unknown".
	listed string
}

// reconcileInstitutions writes the reports' figures of a day where the
// stored row differs or is missing, and zeroes a stored row with trading
// that neither report lists, of a stock listed on an exchange that day (only
// when both reports are in: an OTC stock is absent from the TWSE report).
// Such a stock without a row gets one of zeros when that is sure
// (institutionBlanks).
// The days whose 外投本比 reads the day are computed again.
func (w *Worker) reconcileInstitutions(ctx context.Context, date string, twse map[string]provider.InstitutionFlow, twseOK bool, tpex map[string]provider.InstitutionFlow, tpexOK bool, maxAbsent int) (institutionCheckResult, error) {
	var result institutionCheckResult
	if !twseOK && !tpexOK {
		return result, nil
	}
	type listed struct {
		flow   provider.InstitutionFlow
		market string
	}
	official := map[string]listed{}
	for s, f := range tpex {
		official[s] = listed{f, "tpex"}
	}
	for s, f := range twse {
		official[s] = listed{f, "twse"}
	}
	rev, err := w.S.Revision(ctx)
	if err != nil {
		return result, err
	}
	err = pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		known := map[string]bool{}
		rows, err := tx.Query(ctx, `SELECT symbol FROM instruments`)
		if err != nil {
			return err
		}
		for rows.Next() {
			var s string
			if err = rows.Scan(&s); err != nil {
				rows.Close()
				return err
			}
			known[s] = true
		}
		rows.Close()
		stored := map[string]institutionRow{}
		rows, err = tx.Query(ctx, `SELECT i.symbol,i.foreign_buy,i.foreign_sell,i.trust_buy,i.trust_sell,i.dealer_buy,i.dealer_sell,i.source,
 CASE WHEN l.since IS NOT NULL AND NOT EXISTS(SELECT 1 FROM instrument_events d WHERE d.symbol=i.symbol AND d.kind='delisting'
  AND d.start_date>l.since AND d.start_date<=$1::date) THEN 'listed'
 WHEN l.since IS NULL AND (l.later OR p.market NOT IN ('twse','tpex')) THEN 'other' ELSE 'unknown' END
 FROM institutional i LEFT JOIN prices p ON p.symbol=i.symbol AND p.date=i.date
 LEFT JOIN LATERAL(SELECT max(e.start_date) FILTER(WHERE e.start_date<=$1::date) since,bool_or(e.start_date>$1::date) later
  FROM instrument_events e WHERE e.symbol=i.symbol AND e.kind='listing' AND e.source=ANY($2::text[])) l ON true
 WHERE i.date=$1::date`, date, institutionListingSources)
		if err != nil {
			return err
		}
		for rows.Next() {
			var s string
			var r institutionRow
			if err = rows.Scan(&s, &r.values[0], &r.values[1], &r.values[2], &r.values[3], &r.values[4], &r.values[5], &r.source, &r.listed); err != nil {
				rows.Close()
				return err
			}
			stored[s] = r
		}
		rows.Close()
		if err = rows.Err(); err != nil {
			return err
		}
		// Before the reports' rows are stored: what the site has now is another
		// source's, against which the reports are held.
		var blanks []string
		if twseOK && tpexOK {
			var day institutionDay
			if day, err = institutionBlanks(ctx, tx, date, twse, tpex); err != nil {
				return err
			}
			blanks, result.Doubt = day.Blanks, day.Doubt
		}
		var symbols, sources []string
		var cols [6][]int64
		put := func(symbol, source string, v [6]int64) {
			symbols, sources = append(symbols, symbol), append(sources, source)
			for i := range cols {
				cols[i] = append(cols[i], v[i])
			}
		}
		evidence := map[string]any{}
		for s, o := range official {
			if !known[s] {
				continue
			}
			want := [6]int64{o.flow.ForeignBuy, o.flow.ForeignSell, o.flow.TrustBuy, o.flow.TrustSell, o.flow.DealerBuy, o.flow.DealerSell}
			have, ok := stored[s]
			switch {
			case !ok:
				result.Added++
			case same(have.values, want):
				continue
			case differs(have.values, want):
				result.Fixed++
			default:
				// Only empty fields (the provider's dealers before 2014-12).
				result.Filled++
			}
			put(s, o.market+"_official", want)
			evidence[s] = map[string]any{"market": o.market, "foreign_buy": want[0], "foreign_sell": want[1], "trust_buy": want[2], "trust_sell": want[3], "dealer_buy": want[4], "dealer_sell": want[5], "replaced": have.values, "replaced_source": have.source}
		}
		if twseOK && tpexOK {
			absent := []string{}
			for s, have := range stored {
				if _, ok := official[s]; ok || same(have.values, [6]int64{}) {
					continue
				}
				if have.listed != "listed" {
					if have.listed == "unknown" {
						result.Unverified++
					}
					continue
				}
				absent = append(absent, s)
			}
			if len(absent) > maxAbsent {
				return fmt.Errorf("官方日報沒列出本站 %d 檔有法人買賣的股票，疑為官方表不完整，這一天未修改", len(absent))
			}
			for _, s := range absent {
				result.Zeroed++
				put(s, institutionCheckSource, [6]int64{})
				evidence[s] = map[string]any{"absent_from": []string{"twse", "tpex"}, "replaced": stored[s].values, "replaced_source": stored[s].source}
			}
		}
		if len(symbols) > 0 {
			if err = saveInstitutions(ctx, tx, date, rev, symbols, sources, cols); err != nil {
				return err
			}
			for s, payload := range evidence {
				if _, err = tx.Exec(ctx, `INSERT INTO raw_data(source,dataset,symbol,date,payload,revision) VALUES($1,'institutions',$2,$3,$4,$5)
 ON CONFLICT(source,dataset,symbol,date) DO UPDATE SET payload=excluded.payload,revision=excluded.revision,fetched_at=now()`, institutionCheckSource, s, date, marshal(payload), rev); err != nil {
					return err
				}
			}
			if date >= foreigntrust.First {
				// The 1-20 day periods ending on the day and the next nineteen
				// open days read it; their next sync computes them again.
				if _, err = tx.Exec(ctx, `DELETE FROM foreign_trust_rank_days WHERE date IN(
 SELECT date FROM(SELECT DISTINCT date FROM calendar WHERE is_open AND date>=$1::date)d ORDER BY date LIMIT 20)`, date); err != nil {
					return err
				}
			}
		}
		result.Empty, err = saveInstitutionZeros(ctx, tx, date, rev, blanks)
		return err
	})
	return result, err
}

func saveInstitutions(ctx context.Context, tx pgx.Tx, date string, rev int64, symbols, sources []string, cols [6][]int64) error {
	_, err := tx.Exec(ctx, `INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision)
 SELECT s,$1::date,fb,fs,tb,ts,db,ds,src,$2 FROM unnest($3::text[],$4::bigint[],$5::bigint[],$6::bigint[],$7::bigint[],$8::bigint[],$9::bigint[],$10::text[]) t(s,fb,fs,tb,ts,db,ds,src)
 ON CONFLICT(symbol,date) DO UPDATE SET foreign_buy=excluded.foreign_buy,foreign_sell=excluded.foreign_sell,trust_buy=excluded.trust_buy,trust_sell=excluded.trust_sell,
 dealer_buy=excluded.dealer_buy,dealer_sell=excluded.dealer_sell,source=excluded.source,revision=excluded.revision`,
		date, rev, symbols, cols[0], cols[1], cols[2], cols[3], cols[4], cols[5], sources)
	return err
}

// institutionDay is what two whole reports say of a day's stocks without a row.
type institutionDay struct {
	Date string `json:"date"`
	// TWSE and TPEx are how many securities each report lists.
	TWSE int `json:"twse"`
	TPEx int `json:"tpex"`
	// Blanks had no institutional trading. Unknown are in neither report too,
	// but not known to have been on an exchange that day.
	Blanks  []string `json:"blanks"`
	Unknown int      `json:"unknown"`
	// Doubt is why the day says nothing of them; Blanks is empty then.
	Doubt string `json:"doubt,omitempty"`
}

// institutionBlanks finds the stocks and ETFs of a day without a row that are
// sure to have had no institutional trading (user, 2026-12-27: 要確定都沒有買賣
// 才可以改成 0). The exchanges list every security the institutions traded, so
// it is one with a price on an exchange that day, known to be listed by then
// (the exchange's listing date, or its price limits for the stock that day,
// which a stock of the emerging market has none of: the listing dates are
// those of the stocks still listed; a stock whose trading resumes has no
// limits on that day, and is listed if it has them on the next, and had them
// or institutions trading it before), in neither report. The reports have to be
// whole for that: each lists at least half of its market's stocks that traded, nothing listed that the site
// has trading of is missing from them, and the site had its own source's rows
// of nine in ten of what they list to tell so. Until 2026-12-30 the foreign
// holding had to be the same as the day before as well. It is no evidence: on
// 26,045 days the reports give a stock's foreign buying and selling as 0, the
// holding of 397 (1.5 %) changed all the same, by whole lots, as often as on
// the days a stock is not in them. Foreign persons who are no institution hold
// shares too, and shares are transferred (user, 2026-12-30: the reports stand).
func institutionBlanks(ctx context.Context, q interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, date string, twse, tpex map[string]provider.InstitutionFlow) (institutionDay, error) {
	day := institutionDay{Date: date, TWSE: len(twse), TPEx: len(tpex), Blanks: []string{}}
	rows, err := q.Query(ctx, `SELECT p.symbol,p.market,p.volume>0,n.symbol IS NOT NULL,
 COALESCE(n.foreign_buy,0)+COALESCE(n.foreign_sell,0)+COALESCE(n.trust_buy,0)+COALESCE(n.trust_sell,0)+COALESCE(n.dealer_buy,0)+COALESCE(n.dealer_sell,0)>0,
 l.since IS NOT NULL AND NOT EXISTS(SELECT 1 FROM instrument_events d WHERE d.symbol=p.symbol AND d.kind='delisting' AND d.start_date>l.since AND d.start_date<=p.date)
  OR n.symbol IS NULL AND EXISTS(SELECT 1 FROM dataset_records u WHERE u.dataset='TaiwanStockPriceLimit' AND u.symbol=p.symbol AND u.date=p.date AND (u.payload->>'limit_up')::numeric>0)
  OR n.symbol IS NULL AND (SELECT (u.payload->>'limit_up')::numeric FROM dataset_records u WHERE u.dataset='TaiwanStockPriceLimit' AND u.symbol=p.symbol AND u.date>p.date AND u.date<=p.date+30 ORDER BY u.date LIMIT 1)>0
   AND COALESCE((SELECT (u.payload->>'limit_up')::numeric>0 FROM dataset_records u WHERE u.dataset='TaiwanStockPriceLimit' AND u.symbol=p.symbol AND u.date<p.date ORDER BY u.date DESC LIMIT 1),
    EXISTS(SELECT 1 FROM institutional x WHERE x.symbol=p.symbol AND x.date<p.date AND x.foreign_buy+x.foreign_sell+x.trust_buy+x.trust_sell+x.dealer_buy+x.dealer_sell>0))
 FROM prices p JOIN instruments i ON i.symbol=p.symbol AND i.kind IN ('stock','etf') LEFT JOIN institutional n ON n.symbol=p.symbol AND n.date=p.date
 CROSS JOIN LATERAL(SELECT max(e.start_date) since FROM instrument_events e WHERE e.symbol=p.symbol AND e.kind='listing' AND e.source=ANY($2::text[]) AND e.start_date<=p.date) l
 WHERE p.date=$1::date AND p.market IN ('twse','tpex') ORDER BY p.symbol`, date, institutionListingSources)
	if err != nil {
		return day, err
	}
	traded, reported := map[string]int{}, map[string]int{}
	listed, stored, disagree := 0, 0, 0
	var symbol, market string
	var moved, has, trading, known bool
	if _, err = pgx.ForEachRow(rows, []any{&symbol, &market, &moved, &has, &trading, &known}, func() error {
		_, a := twse[symbol]
		_, b := tpex[symbol]
		if moved {
			traded[market]++
		}
		switch {
		case a || b:
			reported[market]++
			listed++
			if trading {
				stored++
			}
		case trading && known:
			disagree++
		case has:
		case known:
			day.Blanks = append(day.Blanks, symbol)
		default:
			day.Unknown++
		}
		return nil
	}); err != nil {
		return day, err
	}
	if len(day.Blanks) == 0 {
		return day, nil
	}
	switch {
	case reported["twse"]*2 < traded["twse"] || reported["tpex"]*2 < traded["tpex"]:
		day.Doubt = fmt.Sprintf("日報列出的檔數太少（上市 %d／%d、上櫃 %d／%d），可能不完整", reported["twse"], traded["twse"], reported["tpex"], traded["tpex"])
	case disagree > 0:
		day.Doubt = fmt.Sprintf("有 %d 檔本站有法人買賣、日報卻沒列，兩個來源不一致", disagree)
	case stored*10 < listed*9:
		day.Doubt = fmt.Sprintf("本站的法人資料還沒到齊（%d／%d 檔），無法互相核對", stored, listed)
	}
	if day.Doubt != "" {
		day.Blanks = []string{}
	}
	return day, nil
}

func saveInstitutionZeros(ctx context.Context, tx pgx.Tx, date string, rev int64, symbols []string) (int, error) {
	if len(symbols) == 0 {
		return 0, nil
	}
	added, err := tx.Exec(ctx, `INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision)
 SELECT s,$1::date,0,0,0,0,0,0,$2,$3 FROM unnest($4::text[]) s ON CONFLICT DO NOTHING`, date, institutionCheckSource, rev, symbols)
	return int(added.RowsAffected()), err
}

// VerifyInstitutionZeros reads the reports of the days from..to again, the
// newest first, and writes what each says of the stocks without a row to out,
// a line of JSON a day. It changes nothing. Days in done are left out.
func VerifyInstitutionZeros(ctx context.Context, s *store.Store, from, to string, done map[string]bool, out io.Writer, reports func(context.Context, time.Time) (map[string]provider.InstitutionFlow, bool, map[string]provider.InstitutionFlow, bool, error)) error {
	rows, err := s.DB.Query(ctx, `SELECT date::text FROM (SELECT DISTINCT p.date FROM prices p WHERE p.date BETWEEN $1::date AND $2::date AND p.date>=$3::date AND p.market IN ('twse','tpex')) d ORDER BY date DESC`, from, to, provider.TPExInstitutionsFirst)
	if err != nil {
		return err
	}
	dates, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	for _, date := range dates {
		if done[date] {
			continue
		}
		at, _ := time.Parse(time.DateOnly, date)
		twse, twseOK, tpex, tpexOK, err := reports(ctx, at)
		for try := 0; err != nil && try < 4; try++ {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(try+1) * 15 * time.Second):
			}
			twse, twseOK, tpex, tpexOK, err = reports(ctx, at)
		}
		if err != nil {
			return fmt.Errorf("%s：%w", date, err)
		}
		day := institutionDay{Date: date, TWSE: len(twse), TPEx: len(tpex), Blanks: []string{}, Doubt: "沒有兩份日報"}
		if twseOK && tpexOK {
			if day, err = institutionBlanks(ctx, s.DB, date, twse, tpex); err != nil {
				return fmt.Errorf("%s：%w", date, err)
			}
		}
		if err = json.NewEncoder(out).Encode(day); err != nil {
			return err
		}
	}
	return nil
}

// ApplyInstitutionZeros writes the zeros of what VerifyInstitutionZeros wrote,
// all at once: each stock's figures are then computed again once.
func ApplyInstitutionZeros(ctx context.Context, s *store.Store, in io.Reader) (days, doubtful, filled int, err error) {
	rev, err := s.Revision(ctx)
	if err != nil {
		return
	}
	err = pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		for d := json.NewDecoder(in); ; {
			var day institutionDay
			if e := d.Decode(&day); e == io.EOF {
				return nil
			} else if e != nil {
				return e
			}
			if day.Doubt != "" {
				doubtful++
				continue
			}
			n, e := saveInstitutionZeros(ctx, tx, day.Date, rev, day.Blanks)
			if e != nil {
				return fmt.Errorf("%s：%w", day.Date, e)
			}
			days++
			filled += n
		}
	})
	return
}

func same(have [6]*int64, want [6]int64) bool {
	for i, v := range have {
		if v == nil || *v != want[i] {
			return false
		}
	}
	return true
}

// differs is whether a stored figure (not an empty one) differs.
func differs(have [6]*int64, want [6]int64) bool {
	for i, v := range have {
		if v != nil && *v != want[i] {
			return true
		}
	}
	return false
}
