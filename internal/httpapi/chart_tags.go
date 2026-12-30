package httpapi

import (
	"cmp"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"twstock/internal/pinenotify"
	"twstock/internal/pinetext"
	"twstock/internal/research"
)

// K線標籤 (user, 2026-12-30): what a member's Pine script writes on candles,
// on the stock page's own charts. The browser calculates the scripts
// (web/src/chart-tag-engine.ts); here are the member's own settings. A tag of
// a 快速選股 template (2026-12-31) writes 進場 on the days it selects the
// stock (screenerDays).

const maxChartTags = 5

// The page's colours (web/src/chart-tags.ts) and the charts it has: the
// daily candles and the minute charts' intervals.
var (
	chartTagColors     = []string{"gold", "red", "green", "blue", "purple", "cyan", "orange", "gray"}
	chartTagTimeframes = []string{"1D", "1", "5", "10", "15", "30", "60"}
)

// The kinds of a tag: what tells it where to be.
const (
	tagOfScript   = "script"
	tagOfScreener = "screener"
)

type chartTag struct {
	ID         int64    `json:"id"`
	Kind       string   `json:"kind"`
	Name       string   `json:"name"`
	ScreenerID *int64   `json:"screener_id"`
	ScriptID   *int64   `json:"script_id"`
	Source     string   `json:"source"`
	Match      string   `json:"match"`
	Phrases    []string `json:"phrases"`
	Color      string   `json:"color"`
	Timeframes []string `json:"timeframes"`
	Enabled    bool     `json:"enabled"`
}

const chartTagFields = `id,kind,name,screener_id,script_id,COALESCE(source,''),match,phrases,color,timeframes,enabled`

func readChartTag(row pgx.Row) (chartTag, error) {
	var t chartTag
	err := row.Scan(&t.ID, &t.Kind, &t.Name, &t.ScreenerID, &t.ScriptID, &t.Source, &t.Match, &t.Phrases, &t.Color, &t.Timeframes, &t.Enabled)
	return t, err
}

// chartTagProblem is why a script cannot be used, or "".
func chartTagProblem(source string) string {
	if err := pinenotify.CheckSource(source); err != nil {
		return strings.ReplaceAll(err.Error(), "Pine 腳本通知", "K線標籤")
	}
	return ""
}

func (t *chartTag) validate() string {
	t.Name = strings.TrimSpace(t.Name)
	if t.Name == "" || utf8.RuneCountInString(t.Name) > 40 || strings.ContainsAny(t.Name, "\x00\r\n") {
		return "標籤名稱限 1 至 40 字"
	}
	if !slices.Contains(chartTagColors, t.Color) {
		return "請選擇標籤顏色"
	}
	if t.Kind == tagOfScreener {
		// A template judges a stock once a day, and there is one thing to say.
		t.ScriptID, t.Source, t.Match, t.Phrases, t.Timeframes = nil, "", pinetext.Drawn, []string{}, []string{"1D"}
		return ""
	}
	t.ScreenerID = nil
	frames := []string{}
	for _, frame := range chartTagTimeframes {
		if slices.Contains(t.Timeframes, frame) {
			frames = append(frames, frame)
		}
	}
	for _, frame := range t.Timeframes {
		if !slices.Contains(chartTagTimeframes, frame) {
			return "不支援的 K 線週期"
		}
	}
	if len(frames) == 0 {
		return "請至少選一種 K 線週期"
	}
	t.Timeframes = frames
	phrases, err := pinetext.Clean(t.Phrases)
	if err != nil {
		return err.Error()
	}
	t.Phrases = phrases
	switch t.Match {
	case pinetext.Drawn:
	case pinetext.Any:
		if len(phrases) == 0 {
			return "請至少選一個要找的文字，或改成顯示全部標籤"
		}
	default:
		return "請選擇要顯示哪些標籤"
	}
	return ""
}

func (s *Server) chartTags(w http.ResponseWriter, r *http.Request) {
	rows, err := s.S.DB.Query(r.Context(), `SELECT `+chartTagFields+` FROM chart_tags WHERE user_id=$1 ORDER BY id`, user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	type item struct {
		chartTag
		// The template of the tag as it is now: its name, and what changes
		// with it.
		Screener string `json:"screener,omitempty"`
		Version  string `json:"version,omitempty"`
		// One of the library may have become a script the charts cannot run,
		// a template one that has no days of a stock.
		Problem string `json:"problem,omitempty"`
	}
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (item, error) {
		t, err := readChartTag(row)
		return item{chartTag: t}, err
	})
	if err != nil {
		s.dbError(w, err)
		return
	}
	for i := range items {
		t := &items[i]
		if t.Kind == tagOfScript {
			t.Problem = chartTagProblem(t.Source)
			continue
		}
		if t.ScreenerID == nil {
			t.Problem = "這個選股範本已經刪除，請換一個"
			continue
		}
		var d research.ScreenDefinition
		if err = s.S.DB.QueryRow(r.Context(), `SELECT name,to_jsonb(updated_at)#>>'{}',definition FROM screeners WHERE id=$1 AND user_id=$2`, *t.ScreenerID, user(r).ID).Scan(&t.Screener, &t.Version, &d); err != nil {
			s.dbError(w, err)
			return
		}
		if err := d.DaysOfOneStock(); err != nil {
			t.Problem = err.Error()
		}
	}
	write(w, 200, map[string]any{"items": items, "limit": maxChartTags})
}

// chartTagSave adds or changes one. The script is the library's (script_id),
// one pasted (source), or, of one that is changed, the one it has. A tag
// stays of the kind it was made.
func (s *Server) chartTagSave(w http.ResponseWriter, r *http.Request) {
	var in chartTag
	if !decode(w, r, &in) {
		return
	}
	ctx, uid := r.Context(), user(r).ID
	switch in.Kind {
	case "":
		in.Kind = tagOfScript
	case tagOfScript, tagOfScreener:
	default:
		fail(w, 400, "請選擇標籤來源")
		return
	}
	if message := in.validate(); message != "" {
		fail(w, 400, message)
		return
	}
	tx, err := s.S.DB.Begin(ctx)
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer tx.Rollback(ctx)
	// The member's saves one after another: the count holds.
	if _, err = tx.Exec(ctx, `SELECT 1 FROM users WHERE id=$1 FOR NO KEY UPDATE`, uid); err != nil {
		s.dbError(w, err)
		return
	}
	var kept *chartTag
	if r.Method == http.MethodPut {
		t, err := readChartTag(tx.QueryRow(ctx, `SELECT `+chartTagFields+` FROM chart_tags WHERE id=$1 AND user_id=$2`, pathID(r), uid))
		if errors.Is(err, pgx.ErrNoRows) {
			fail(w, 404, "找不到這組標籤，可能已經刪除")
			return
		}
		if err != nil {
			s.dbError(w, err)
			return
		}
		if t.Kind != in.Kind {
			fail(w, 400, "已存的標籤不能改來源，請刪除後重新新增")
			return
		}
		kept = &t
	} else {
		var count int
		if err = tx.QueryRow(ctx, `SELECT count(*) FROM chart_tags WHERE user_id=$1`, uid).Scan(&count); err != nil {
			s.dbError(w, err)
			return
		}
		if count >= maxChartTags {
			fail(w, 409, fmt.Sprintf("最多 %d 組標籤，請先刪除不用的", maxChartTags))
			return
		}
	}
	var source *string
	switch {
	case in.Kind == tagOfScreener && in.ScreenerID == nil:
		// One whose template is gone can still be switched off or renamed.
		if kept == nil || kept.ScreenerID != nil {
			fail(w, 400, "請選擇選股範本")
			return
		}
	case in.Kind == tagOfScreener:
		var d research.ScreenDefinition
		err = tx.QueryRow(ctx, `SELECT definition FROM screeners WHERE id=$1 AND user_id=$2 FOR KEY SHARE`, *in.ScreenerID, uid).Scan(&d)
		if errors.Is(err, pgx.ErrNoRows) {
			fail(w, 404, "找不到這個選股範本，請重新選擇")
			return
		}
		if err != nil {
			s.dbError(w, err)
			return
		}
		if err := d.DaysOfOneStock(); err != nil && (kept == nil || kept.ScreenerID == nil || *kept.ScreenerID != *in.ScreenerID) {
			fail(w, 400, err.Error())
			return
		}
	case in.ScriptID != nil:
		// FOR SHARE: a save in the library at the same time comes after, and is followed.
		err = tx.QueryRow(ctx, `SELECT source FROM pine_scripts WHERE id=$1 AND user_id=$2 FOR SHARE`, *in.ScriptID, uid).Scan(&in.Source)
		if errors.Is(err, pgx.ErrNoRows) {
			fail(w, 404, "找不到這份腳本，請重新選擇")
			return
		}
		if err != nil {
			s.dbError(w, err)
			return
		}
	case in.Source == "" && kept != nil:
		in.Source = kept.Source
	}
	// One that is only switched off or renamed keeps a script that no longer runs.
	if in.Kind == tagOfScript {
		if message := chartTagProblem(in.Source); message != "" && (kept == nil || kept.Source != in.Source) {
			fail(w, 400, message)
			return
		}
		source = &in.Source
	}
	args := []any{uid, in.Name, in.ScriptID, source, in.Match, in.Phrases, in.Color, in.Timeframes, in.Enabled, in.ScreenerID}
	query := `INSERT INTO chart_tags(user_id,name,script_id,source,match,phrases,color,timeframes,enabled,screener_id,kind) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ` + chartTagFields
	status := 201
	if kept != nil {
		query = `UPDATE chart_tags SET name=$2,script_id=$3,source=$4,match=$5,phrases=$6,color=$7,timeframes=$8,enabled=$9,screener_id=$10,updated_at=now() WHERE user_id=$1 AND id=$11 RETURNING ` + chartTagFields
		args, status = append(args, kept.ID), 200
	} else {
		args = append(args, in.Kind)
	}
	saved, err := readChartTag(tx.QueryRow(ctx, query, args...))
	if err == nil {
		err = tx.Commit(ctx)
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, status, saved)
}

func (s *Server) chartTagDelete(w http.ResponseWriter, r *http.Request) {
	result, err := s.S.DB.Exec(r.Context(), `DELETE FROM chart_tags WHERE id=$1 AND user_id=$2`, pathID(r), user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if result.RowsAffected() == 0 {
		fail(w, 404, "找不到這組標籤，可能已經刪除")
		return
	}
	write(w, 200, map[string]bool{"ok": true})
}

// screenerDaysAtOnce: the days of a stock take the site a second or less of
// calculating, which many pages at once would not leave to the others.
var screenerDaysAtOnce = make(chan struct{}, 2)

// screenerDays are the days from ?from to ?end on which the member's own
// template selects a stock, as the screening page finds them. Without a from
// they begin with the stock's first price, which is told as earliest.
func (s *Server) screenerDays(w http.ResponseWriter, r *http.Request) {
	ctx, uid, q := r.Context(), user(r).ID, r.URL.Query()
	symbol, from, end := q.Get("symbol"), q.Get("from"), q.Get("end")
	if symbol == "" || len(symbol) > 12 {
		fail(w, 400, "請指定股票")
		return
	}
	for _, date := range []string{cmp.Or(from, end), end} {
		if _, err := time.Parse(time.DateOnly, date); err != nil {
			fail(w, 400, "日期格式不正確")
			return
		}
	}
	var d research.ScreenDefinition
	err := s.S.DB.QueryRow(ctx, `SELECT definition FROM screeners WHERE id=$1 AND user_id=$2`, pathID(r), uid).Scan(&d)
	if errors.Is(err, pgx.ErrNoRows) {
		fail(w, 404, "找不到選股範本")
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	if err := d.DaysOfOneStock(); err != nil {
		fail(w, 400, err.Error())
		return
	}
	var earliest *string
	if err = s.S.DB.QueryRow(ctx, `SELECT min(date)::text FROM prices WHERE symbol=$1`, symbol).Scan(&earliest); err != nil {
		s.dbError(w, err)
		return
	}
	days := []string{}
	if earliest != nil {
		from = max(from, *earliest)
		select {
		case screenerDaysAtOnce <- struct{}{}:
			defer func() { <-screenerDaysAtOnce }()
		case <-ctx.Done():
			return
		}
		if days, err = research.ScreenDays(ctx, s.S, d, symbol, from, end, uid); err != nil {
			if ctx.Err() == nil {
				s.dbError(w, err)
			}
			return
		}
	}
	write(w, 200, map[string]any{"days": days, "from": from, "end": end, "earliest": earliest})
}
