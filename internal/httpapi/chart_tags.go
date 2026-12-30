package httpapi

import (
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"twstock/internal/pinenotify"
	"twstock/internal/pinetext"
)

// K線標籤 (user, 2026-12-30): what a member's Pine script writes on candles,
// on the stock page's own charts. The browser calculates the scripts
// (web/src/chart-tag-engine.ts); here are the member's own settings.

const maxChartTags = 5

// The page's colours (web/src/chart-tags.ts) and the charts it has: the
// daily candles and the minute charts' intervals.
var (
	chartTagColors     = []string{"gold", "red", "green", "blue", "purple", "cyan", "orange", "gray"}
	chartTagTimeframes = []string{"1D", "1", "5", "10", "15", "30", "60"}
)

type chartTag struct {
	ID         int64    `json:"id"`
	Name       string   `json:"name"`
	ScriptID   *int64   `json:"script_id"`
	Source     string   `json:"source"`
	Match      string   `json:"match"`
	Phrases    []string `json:"phrases"`
	Color      string   `json:"color"`
	Timeframes []string `json:"timeframes"`
	Enabled    bool     `json:"enabled"`
}

const chartTagFields = `id,name,script_id,source,match,phrases,color,timeframes,enabled`

func readChartTag(row pgx.Row) (chartTag, error) {
	var t chartTag
	err := row.Scan(&t.ID, &t.Name, &t.ScriptID, &t.Source, &t.Match, &t.Phrases, &t.Color, &t.Timeframes, &t.Enabled)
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
		// One of the library may have become a script the charts cannot run.
		Problem string `json:"problem,omitempty"`
	}
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (item, error) {
		t, err := readChartTag(row)
		return item{t, chartTagProblem(t.Source)}, err
	})
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"items": items, "limit": maxChartTags})
}

// chartTagSave adds or changes one. The script is the library's (script_id),
// one pasted (source), or, of one that is changed, the one it has.
func (s *Server) chartTagSave(w http.ResponseWriter, r *http.Request) {
	var in chartTag
	if !decode(w, r, &in) {
		return
	}
	ctx, uid := r.Context(), user(r).ID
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
	switch {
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
	if message := chartTagProblem(in.Source); message != "" && (kept == nil || kept.Source != in.Source) {
		fail(w, 400, message)
		return
	}
	args := []any{uid, in.Name, in.ScriptID, in.Source, in.Match, in.Phrases, in.Color, in.Timeframes, in.Enabled}
	query := `INSERT INTO chart_tags(user_id,name,script_id,source,match,phrases,color,timeframes,enabled) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ` + chartTagFields
	status := 201
	if kept != nil {
		query = `UPDATE chart_tags SET name=$2,script_id=$3,source=$4,match=$5,phrases=$6,color=$7,timeframes=$8,enabled=$9,updated_at=now() WHERE user_id=$1 AND id=$10 RETURNING ` + chartTagFields
		args, status = append(args, kept.ID), 200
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
