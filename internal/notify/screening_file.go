package notify

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"

	"twstock/internal/research"
	"twstock/internal/screenexport"
	"twstock/internal/store"
)

// ErrLargeFile is a file too large to send along: it is on the site.
var ErrLargeFile = errors.New("the file is too large for a message")

const (
	// fileMax is under what Discord takes from a webhook, 10 MB; Telegram
	// takes 50.
	fileMax = 8 << 20
	// fileRows is where a workbook is not worth making to find that out.
	fileRows = 100_000
)

// ScreeningFile is the Excel file of a finished screening's matched stocks,
// the one its result page downloads; nil when nothing matched.
func ScreeningFile(ctx context.Context, s *store.Store, run int64) (*Attachment, error) {
	var name, from, to string
	var raw []byte
	var descending bool
	var matched int
	if err := s.DB.QueryRow(ctx, `SELECT r.name,COALESCE(r.range_start::text,''),COALESCE(r.range_end,r.date)::text,r.definition,COALESCE((r.definition->>'descending')::boolean,true),
  (SELECT count(*) FROM screening_results x WHERE x.run_id=r.id AND x.status='matched') FROM screening_runs r WHERE r.id=$1`, run).
		Scan(&name, &from, &to, &raw, &descending, &matched); err != nil {
		return nil, err
	}
	if matched == 0 {
		return nil, nil
	}
	if matched > fileRows {
		return nil, ErrLargeFile
	}
	var d research.ScreenDefinition
	if err := json.Unmarshal(raw, &d); err != nil {
		return nil, err
	}
	columns, items, rows, err := screenexport.Results(ctx, s.DB, strconv.FormatInt(run, 10), "matched", nil, d, screenexport.Order("", "", descending))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out bytes.Buffer
	if err = screenexport.WriteXLSX(&out, columns, items); err != nil {
		return nil, err
	}
	if out.Len() > fileMax {
		return nil, ErrLargeFile
	}
	if from != "" && from != to {
		to = from + "_" + to
	}
	return &Attachment{Name: fileName(name, "快速選股") + "_" + to + ".xlsx", Type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", Data: out.Bytes()}, nil
}

// fileName is a template's or a script's name as a file can have it, or other
// when nothing is left of it.
func fileName(name, other string) string {
	name = strings.Map(func(r rune) rune {
		if r < ' ' || strings.ContainsRune(`\/:*?"<>|`, r) {
			return '_'
		}
		return r
	}, name)
	if name = strings.Trim(cut(name, 60), " ."); name == "" {
		return other
	}
	return name
}
