package research

import (
	"context"
	"fmt"
	"twstock/internal/analysis"
	"twstock/internal/store"
)

// summarizeSources condenses the sources a screening result keeps. They were
// stored whole: every result of a margin condition held the stock's entire
// margin history, about 1 MB, though only an admin ever opens 來源與資料版本.
// A dataset's rows become their count, date range and highest revision; a
// list of days becomes its count and range. compactSourcesSQL writes the same
// summary into the results stored before.
func summarizeSources(sources []map[string]any) []map[string]any {
	out := []map[string]any{}
	groups := map[string]map[string]any{}
	for _, src := range sources {
		if _, row := src["record_key"]; row {
			kind := "records"
			if _, published := src["available_at"]; published {
				kind = "publications"
			}
			key := kind + "\x00" + text(src["dataset"])
			g := groups[key]
			if g == nil {
				g = map[string]any{"dataset": src["dataset"], kind: 0, "from": nil, "to": nil, "max_revision": nil}
				groups[key] = g
				out = append(out, g)
			}
			g[kind] = g[kind].(int) + 1
			widen(g, text(src["date"]))
			if rev, ok := num(src["revision"]); ok && (g["max_revision"] == nil || rev > g["max_revision"].(float64)) {
				g["max_revision"] = rev
			}
			continue
		}
		summary := map[string]any{}
		for k, v := range src {
			summary[k] = v
		}
		switch v := src["dates"].(type) {
		case []string:
			delete(summary, "dates")
			summary["days"], summary["from"], summary["to"] = len(v), nil, nil
			for _, date := range v {
				widen(summary, date)
			}
		}
		switch v := src["days"].(type) {
		case []analysis.ChipDay:
			summary["days"], summary["from"], summary["to"] = len(v), nil, nil
			for _, day := range v {
				widen(summary, day.Date)
			}
		case map[string]analysis.BranchDay:
			summary["days"], summary["from"], summary["to"], summary["max_revision"] = len(v), nil, nil, nil
			for date, day := range v {
				widen(summary, date)
				if summary["max_revision"] == nil || day.Revision > summary["max_revision"].(int64) {
					summary["max_revision"] = day.Revision
				}
			}
		}
		out = append(out, summary)
	}
	return out
}

func widen(summary map[string]any, date string) {
	if date == "" {
		return
	}
	if from, _ := summary["from"].(string); from == "" || date < from {
		summary["from"] = date
	}
	if to, _ := summary["to"].(string); to == "" || date > to {
		summary["to"] = date
	}
}

// compactSourcesSQL is summarizeSources for a stored payload: $1 is the
// payload's sources.
const compactSourcesSQL = `SELECT COALESCE(jsonb_agg(summary ORDER BY position),'[]'::jsonb) FROM (
	SELECT min(o) position, jsonb_build_object('dataset',e->>'dataset',
		CASE WHEN e ? 'available_at' THEN 'publications' ELSE 'records' END,count(*),
		'from',min(e->>'date' COLLATE "C"),'to',max(e->>'date' COLLATE "C"),'max_revision',max((e->>'revision')::numeric)) summary
	FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY s(e,o) WHERE e ? 'record_key'
	GROUP BY e->>'dataset', e ? 'available_at'
	UNION ALL
	SELECT o, CASE
		WHEN jsonb_typeof(e->'dates')='array' THEN (e-'dates')||jsonb_build_object('days',jsonb_array_length(e->'dates'),
			'from',(SELECT min(x COLLATE "C") FROM jsonb_array_elements_text(e->'dates') x),'to',(SELECT max(x COLLATE "C") FROM jsonb_array_elements_text(e->'dates') x))
		WHEN jsonb_typeof(e->'days')='array' THEN (e-'days')||jsonb_build_object('days',jsonb_array_length(e->'days'),
			'from',(SELECT min(x->>'date' COLLATE "C") FROM jsonb_array_elements(e->'days') x),'to',(SELECT max(x->>'date' COLLATE "C") FROM jsonb_array_elements(e->'days') x))
		WHEN jsonb_typeof(e->'days')='object' THEN (e-'days')||jsonb_build_object('days',(SELECT count(*) FROM jsonb_object_keys(e->'days')),
			'from',(SELECT min(k COLLATE "C") FROM jsonb_object_keys(e->'days') k),'to',(SELECT max(k COLLATE "C") FROM jsonb_object_keys(e->'days') k),
			'max_revision',(SELECT max((v->>'revision')::numeric) FROM jsonb_each(e->'days') d(k,v)))
		ELSE e END
	FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY s(e,o) WHERE NOT e ? 'record_key'
) t`

// A stored payload whose sources still hold rows or lists of days.
const wholeSourcesPath = `$.sources[*] ? (exists(@.record_key) || @.dates.type() == "array" || @.days.type() == "array" || @.days.type() == "object")`

// CompactScreeningSources rewrites the sources of the screening results
// stored before summarizeSources, one run day at a time, and reports each
// day it rewrote. The results themselves are unchanged.
func CompactScreeningSources(ctx context.Context, s *store.Store, report func(run int64, date string, rows int64)) error {
	rows, err := s.DB.Query(ctx, `SELECT DISTINCT run_id,date::text FROM screening_results ORDER BY run_id,date`)
	if err != nil {
		return err
	}
	type day struct {
		run  int64
		date string
	}
	days := []day{}
	for rows.Next() {
		var d day
		if err = rows.Scan(&d.run, &d.date); err != nil {
			rows.Close()
			return err
		}
		days = append(days, d)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	for _, d := range days {
		tag, err := s.DB.Exec(ctx, `UPDATE screening_results r SET payload=jsonb_set(r.payload,'{sources}',(`+
			replaceParam(compactSourcesSQL, "r.payload->'sources'")+`))
			WHERE r.run_id=$1 AND r.date=$2::date AND jsonb_path_exists(r.payload,'`+wholeSourcesPath+`')`, d.run, d.date)
		if err != nil {
			return fmt.Errorf("選股結果 %d %s：%w", d.run, d.date, err)
		}
		if report != nil {
			report(d.run, d.date, tag.RowsAffected())
		}
	}
	return nil
}

// replaceParam puts an expression where compactSourcesSQL takes $1.
func replaceParam(q, expr string) string {
	out := []byte{}
	for i := 0; i < len(q); i++ {
		if q[i] == '$' && i+1 < len(q) && q[i+1] == '1' && (i+2 == len(q) || q[i+2] < '0' || q[i+2] > '9') {
			out = append(out, "("+expr+")"...)
			i++
			continue
		}
		out = append(out, q[i])
	}
	return string(out)
}
