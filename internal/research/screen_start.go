package research

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// ScreeningStart is a 快速選股 about to run, checked already.
type ScreeningStart struct {
	User int64
	// Requested is the day asked for; Dates are the trading days it judges.
	Requested string
	Dates     []string
	// Start and End are set for a range.
	Start, End *string
	Definition ScreenDefinition
	Version    string
	// Parent is the run a refinement takes its stocks from.
	Parent   *int64
	Name     string
	Intraday bool
	// Channels are where the member is told of a run that starts by itself
	// (自動選股通知); nil for one the member starts.
	Channels []string
}

// StartScreening records the run, the stocks of each of its days as they are
// now, and its job, for the screening worker. A refinement without a name
// keeps its parent's.
func StartScreening(ctx context.Context, tx pgx.Tx, in ScreeningStart) (run, job int64, total int, err error) {
	last := in.Dates[len(in.Dates)-1]
	err = tx.QueryRow(ctx, `INSERT INTO screening_runs(user_id,requested_date,date,range_start,range_end,definition,engine_version,revision,parent_run_id,name,intraday,auto_channels)
		VALUES($1,$2,$3,$4,$5,$6,$7,(SELECT last_value FROM data_revision_seq),$8,
			COALESCE(NULLIF($9,''),(SELECT p.name FROM screening_runs p WHERE p.id=$8 AND p.user_id=$1),''),$10,$11) RETURNING id`,
		in.User, in.Requested, last, in.Start, in.End, in.Definition, in.Version, in.Parent, in.Name, in.Intraday, in.Channels).Scan(&run)
	if err != nil {
		return 0, 0, 0, err
	}
	for _, date := range in.Dates {
		stocks, err := ScreenUniverse(ctx, tx, in.Definition, date, in.User, in.Parent)
		if err != nil {
			return 0, 0, 0, err
		}
		if stocks == nil {
			stocks = []Instrument{}
		}
		if _, err = tx.Exec(ctx, `INSERT INTO screening_run_days(run_id,date,universe) VALUES($1,$2,$3)`, run, date, stocks); err != nil {
			return 0, 0, 0, err
		}
		total += len(stocks)
	}
	err = tx.QueryRow(ctx, `INSERT INTO jobs(kind,params,created_by,total,message) VALUES('screening',jsonb_build_object('run_id',$1::bigint),$2,$3,'等待本機選股') RETURNING id`, run, in.User, total).Scan(&job)
	if err == nil {
		_, err = tx.Exec(ctx, `UPDATE screening_runs SET job_id=$1 WHERE id=$2`, job, run)
	}
	return run, job, total, err
}
