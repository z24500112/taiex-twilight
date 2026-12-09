package r4

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"reflect"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Repo stores the model inputs and the published readings (migration 052).
type Repo struct{ DB *pgxpool.Pool }

// Imported reports whether the accepted history has been loaded.
func (r Repo) Imported(ctx context.Context) (bool, error) {
	var n int
	e := r.DB.QueryRow(ctx, `SELECT count(*) FROM r4_inputs WHERE origin='handoff'`).Scan(&n)
	return n > 0, e
}

// Import loads the accepted history and wording, then publishes every day's
// reading. Running it again with the same package changes nothing; a stored
// day whose values differ is refused, never overwritten.
func (r Repo) Import(ctx context.Context, h *Handoff) (int, error) {
	tx, e := r.DB.Begin(ctx)
	if e != nil {
		return 0, e
	}
	defer tx.Rollback(ctx)
	existing := map[string]Row{}
	rows, e := tx.Query(ctx, `SELECT date::text,row FROM r4_inputs WHERE date<=$1`, FrozenThrough)
	if e != nil {
		return 0, e
	}
	for rows.Next() {
		var date string
		var row Row
		if e = rows.Scan(&date, &row); e != nil {
			rows.Close()
			return 0, e
		}
		existing[date] = row
	}
	rows.Close()
	if e = rows.Err(); e != nil {
		return 0, e
	}
	batch := &pgx.Batch{}
	for _, row := range h.Rows {
		if old, ok := existing[row.Date]; ok {
			if !reflect.DeepEqual(old, row) {
				return 0, fmt.Errorf("%s 已有不同的輸入值，不覆寫", row.Date)
			}
			continue
		}
		batch.Queue(`INSERT INTO r4_inputs(date,row,origin,sources) VALUES($1,$2,'handoff',$3)`, row.Date, row,
			map[string]string{"package": "暮盤_R4_工程師程式碼.zip", "file": handoffRaw})
	}
	for date, l := range h.Labels {
		batch.Queue(`INSERT INTO r4_labels(date,c,f) VALUES($1,$2,$3) ON CONFLICT(date) DO NOTHING`, date, l.C, l.F)
	}
	if e = tx.SendBatch(ctx, batch).Close(); e != nil {
		return 0, e
	}
	if e = tx.Commit(ctx); e != nil {
		return 0, e
	}
	return r.Publish(ctx, "")
}

// Inputs reads every stored input row in date order.
func (r Repo) Inputs(ctx context.Context) ([]Row, error) {
	rows, e := r.DB.Query(ctx, `SELECT row FROM r4_inputs ORDER BY date`)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	var out []Row
	for rows.Next() {
		var row Row
		if e = rows.Scan(&row); e != nil {
			return nil, e
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

// Labels reads the workbook's C/F wording.
func (r Repo) Labels(ctx context.Context) (map[string]Legacy, error) {
	rows, e := r.DB.Query(ctx, `SELECT date::text,c,f FROM r4_labels`)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := map[string]Legacy{}
	for rows.Next() {
		var date, c, f string
		if e = rows.Scan(&date, &c, &f); e != nil {
			return nil, e
		}
		out[date] = Legacy{C: c, CHeader: "主狀態", F: f, FHeader: "大回檔警報存續"}
	}
	return out, rows.Err()
}

// LastInputDate is the latest day with stored inputs, "" before the import.
func (r Repo) LastInputDate(ctx context.Context) (string, error) {
	var d *string
	e := r.DB.QueryRow(ctx, `SELECT max(date)::text FROM r4_inputs`).Scan(&d)
	if d == nil {
		return "", e
	}
	return *d, e
}

// Stale reports whether some reading is missing or was produced by another
// engine version.
func (r Repo) Stale(ctx context.Context) (bool, error) {
	var stale bool
	e := r.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM r4_daily WHERE engine<>$1)
     OR (SELECT count(*) FROM r4_inputs WHERE date>=$2::date)<>(SELECT count(*) FROM r4_daily)`, EngineVersion, EvaluationStart).Scan(&stale)
	return stale, e
}

// Publish recalculates the whole history and stores the readings of the
// days from `from` on ("" for every day). Earlier readings never change when
// a day is appended, because no reading uses a later day.
func (r Repo) Publish(ctx context.Context, from string) (int, error) {
	rows, e := r.Inputs(ctx)
	if e != nil {
		return 0, e
	}
	labels, e := r.Labels(ctx)
	if e != nil {
		return 0, e
	}
	res, e := Compute(rows)
	if e != nil {
		return 0, e
	}
	tx, e := r.DB.Begin(ctx)
	if e != nil {
		return 0, e
	}
	defer tx.Rollback(ctx)
	batch := &pgx.Batch{}
	n := 0
	for _, date := range res.Dates() {
		if date < from {
			continue
		}
		p, e := res.Payload(date, labels)
		if e != nil {
			return 0, e
		}
		b, e := json.Marshal(p)
		if e != nil {
			return 0, e
		}
		batch.Queue(`INSERT INTO r4_daily(date,payload,engine,computed_at) VALUES($1,$2,$3,now())
     ON CONFLICT(date) DO UPDATE SET payload=excluded.payload,engine=excluded.engine,computed_at=now()`, date, b, EngineVersion)
		n++
	}
	if e = tx.SendBatch(ctx, batch).Close(); e != nil {
		return 0, e
	}
	return n, tx.Commit(ctx)
}

// AddDay stores a complete new day and publishes its reading.
func (r Repo) AddDay(ctx context.Context, row Row, sources map[string]any) error {
	if missing := row.Missing(); len(missing) > 0 {
		return fmt.Errorf("%s 缺少 %v", row.Date, missing)
	}
	tag, e := r.DB.Exec(ctx, `INSERT INTO r4_inputs(date,row,origin,sources) VALUES($1,$2,'site',$3) ON CONFLICT(date) DO NOTHING`, row.Date, row, sources)
	if e != nil {
		return e
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("%s 已有輸入值", row.Date)
	}
	if _, e = r.Publish(ctx, row.Date); e != nil {
		// Keep inputs and readings in step: a day that cannot be calculated
		// waits instead of standing without a reading.
		if _, err := r.DB.Exec(ctx, `DELETE FROM r4_inputs WHERE date=$1 AND origin='site'`, row.Date); err != nil {
			return fmt.Errorf("%v; rollback: %w", e, err)
		}
		return e
	}
	_, e = r.DB.Exec(ctx, `DELETE FROM r4_runs WHERE date<=$1`, row.Date)
	return e
}

// Waiting records what a trading day still lacks and when to look again.
func (r Repo) Waiting(ctx context.Context, date string, missing []string, reason string, next time.Time) error {
	_, e := r.DB.Exec(ctx, `INSERT INTO r4_runs(date,missing,reason,attempts,next_attempt,updated_at) VALUES($1,$2,$3,1,$4,now())
     ON CONFLICT(date) DO UPDATE SET missing=excluded.missing,reason=excluded.reason,attempts=r4_runs.attempts+1,next_attempt=excluded.next_attempt,updated_at=now()`,
		date, missing, reason, next)
	return e
}

// NextAttempt is when a waiting day may be tried again (zero when not waiting).
func (r Repo) NextAttempt(ctx context.Context, date string) (time.Time, error) {
	var t time.Time
	e := r.DB.QueryRow(ctx, `SELECT next_attempt FROM r4_runs WHERE date=$1`, date).Scan(&t)
	if e == pgx.ErrNoRows {
		return time.Time{}, nil
	}
	return t, e
}

// SaveMarketCap keeps a listed market cap value. A day already used by a
// published reading keeps its value; a differing later value is reported.
func (r Repo) SaveMarketCap(ctx context.Context, date string, value float64, origin, anchor, sha string) (bool, error) {
	var stored float64
	e := r.DB.QueryRow(ctx, `INSERT INTO r4_market_caps(date,value_yi,origin,anchor_date,raw_sha256) VALUES($1,$2,$3,NULLIF($4,'')::date,NULLIF($5,''))
     ON CONFLICT(date) DO UPDATE SET value_yi=excluded.value_yi,origin=excluded.origin,anchor_date=excluded.anchor_date,raw_sha256=excluded.raw_sha256,fetched_at=now()
     WHERE NOT EXISTS(SELECT 1 FROM r4_inputs WHERE date=$1)
     RETURNING value_yi`, date, value, origin, anchor, sha).Scan(&stored)
	if e == pgx.ErrNoRows {
		if e = r.DB.QueryRow(ctx, `SELECT value_yi FROM r4_market_caps WHERE date=$1`, date).Scan(&stored); e != nil {
			return false, e
		}
		return stored == value, nil
	}
	return e == nil, e
}

// MarketCap is the stored listed market cap of a day.
func (r Repo) MarketCap(ctx context.Context, date string) (*float64, error) {
	var v float64
	e := r.DB.QueryRow(ctx, `SELECT value_yi FROM r4_market_caps WHERE date=$1`, date).Scan(&v)
	if e == pgx.ErrNoRows {
		return nil, nil
	}
	return &v, e
}

// SaveWorkbook keeps the accepted workbook as the export template after
// checking that it can be filled.
func (r Repo) SaveWorkbook(ctx context.Context, b []byte) (string, error) {
	if _, e := FillWorkbook(b, &Report{AsOf: FrozenThrough}, WorkbookInfo{Through: FrozenThrough, Generated: time.Now()}); e != nil {
		return "", e
	}
	sum := sha256.Sum256(b)
	digest := hex.EncodeToString(sum[:])
	_, e := r.DB.Exec(ctx, `INSERT INTO r4_workbook(id,workbook,sha256) VALUES(1,$1,$2)
     ON CONFLICT(id) DO UPDATE SET workbook=excluded.workbook,sha256=excluded.sha256,imported_at=now()`, b, digest)
	return digest, e
}

// Workbook is the export template, nil before it is loaded.
func (r Repo) Workbook(ctx context.Context) ([]byte, string, error) {
	var b []byte
	var digest string
	e := r.DB.QueryRow(ctx, `SELECT workbook,sha256 FROM r4_workbook WHERE id=1`).Scan(&b, &digest)
	if e == pgx.ErrNoRows {
		return nil, "", nil
	}
	return b, digest, e
}

// Sources lists where each input of the days assembled by the site came from.
func (r Repo) Sources(ctx context.Context) (map[string]map[string]string, error) {
	rows, e := r.DB.Query(ctx, `SELECT date::text,sources FROM r4_inputs WHERE origin='site'`)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := map[string]map[string]string{}
	for rows.Next() {
		var date string
		var sources map[string]string
		if e = rows.Scan(&date, &sources); e != nil {
			return nil, e
		}
		out[date] = sources
	}
	return out, rows.Err()
}
