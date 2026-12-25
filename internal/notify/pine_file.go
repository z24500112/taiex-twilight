package notify

import (
	"context"

	"twstock/internal/pinenotify"
	"twstock/internal/store"
)

// PineFile is the Excel file of a finished 腳本通知, the one its mail brings
// and its result page downloads; nil when no stock is listed.
func PineFile(ctx context.Context, s *store.Store, id int64) (*Attachment, error) {
	run, err := pinenotify.LoadRun(ctx, s.DB, id)
	if err != nil {
		return nil, err
	}
	rows, err := pinenotify.LoadRows(ctx, s.DB, run)
	if err != nil {
		return nil, err
	}
	if pinenotify.Summarize(rows).Listed == 0 {
		return nil, nil
	}
	book, err := pinenotify.Workbook(run, rows)
	if err != nil {
		return nil, err
	}
	if len(book) > fileMax {
		return nil, ErrLargeFile
	}
	return &Attachment{Name: fileName(run.Name, "腳本通知") + "_" + run.Date + ".xlsx", Type: pinenotify.WorkbookType, Data: book}, nil
}
