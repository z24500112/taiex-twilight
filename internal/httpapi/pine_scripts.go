package httpapi

import (
	_ "embed"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

type pineScript struct {
	ID         int64     `json:"id"`
	Name       string    `json:"name"`
	Source     string    `json:"source"`
	ImportPath string    `json:"import_path"`
	Revision   int64     `json:"revision"`
	UpdatedAt  time.Time `json:"updated_at"`
}

type pineScriptInput struct {
	Name       string `json:"name"`
	Source     string `json:"source"`
	ImportPath string `json:"import_path"`
	Revision   int64  `json:"revision"`
}

var pineImportPath = regexp.MustCompile(`^[^/\s[:cntrl:]]+/[^/\s[:cntrl:]]+/[1-9][0-9]*$`)

//go:embed pine_libraries/ZigZag-9.pine
var pineZigZag9 string

//go:embed pine_libraries/RelativeValue-4.pine
var pineRelativeValue4 string

//go:embed pine_libraries/RelativeValue-3-compat.pine
var pineRelativeValue3Compat string

//go:embed pine_libraries/ta-14.pine
var pineTa14 string

var bundledPineLibraries = map[string]string{
	"TradingView/ZigZag/9":        pineZigZag9,
	"TradingView/RelativeValue/3": pineRelativeValue3Compat,
	"TradingView/RelativeValue/4": pineRelativeValue4,
	"TradingView/ta/14":           pineTa14,
}

func (b *pineScriptInput) validate() string {
	b.Name = strings.TrimSpace(b.Name)
	if b.Name == "" || utf8.RuneCountInString(b.Name) > 128 || strings.ContainsRune(b.Name, 0) {
		return "腳本名稱限 1 至 128 字"
	}
	if strings.TrimSpace(b.Source) == "" || strings.ContainsRune(b.Source, 0) {
		return "請提供腳本原始碼"
	}
	if b.ImportPath != "" && (len(b.ImportPath) > 512 || !pineImportPath.MatchString(b.ImportPath)) {
		return "函式庫路徑格式為 作者/名稱/版本，版本從 1 開始"
	}
	return ""
}

const pineFields = "id, name, source, import_path, revision, updated_at"

func readPineScript(row pgx.Row) (pineScript, error) {
	var script pineScript
	err := row.Scan(&script.ID, &script.Name, &script.Source, &script.ImportPath, &script.Revision, &script.UpdatedAt)
	return script, err
}

func (s *Server) pineError(w http.ResponseWriter, err error) {
	var dbErr *pgconn.PgError
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		fail(w, http.StatusNotFound, "找不到腳本或指定的函式庫版本")
	case errors.As(err, &dbErr) && dbErr.Code == "23505" && dbErr.ConstraintName == "pine_scripts_by_import":
		fail(w, http.StatusConflict, "此版本的函式庫已存在")
	default:
		s.dbError(w, err)
	}
}

func (s *Server) listPineScripts(w http.ResponseWriter, r *http.Request) {
	items, err := s.S.JSON(r.Context(), `
		SELECT to_jsonb(s) FROM (
			SELECT id, name, import_path, revision, updated_at, shared_at FROM pine_scripts
			WHERE user_id=$1 ORDER BY updated_at DESC, id DESC
		) s`, user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) getPineScript(w http.ResponseWriter, r *http.Request) {
	var row pgx.Row
	var importPath string
	if author := r.PathValue("author"); author != "" {
		importPath = strings.Join([]string{author, r.PathValue("name"), r.PathValue("version")}, "/")
		row = s.S.DB.QueryRow(r.Context(), "SELECT "+pineFields+" FROM pine_scripts WHERE user_id=$1 AND import_path=$2", user(r).ID, importPath)
	} else {
		id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
		row = s.S.DB.QueryRow(r.Context(), "SELECT "+pineFields+" FROM pine_scripts WHERE user_id=$1 AND id=$2", user(r).ID, id)
	}
	script, err := readPineScript(row)
	if errors.Is(err, pgx.ErrNoRows) {
		if source, ok := bundledPineLibraries[importPath]; ok {
			write(w, http.StatusOK, map[string]string{"name": r.PathValue("name"), "import_path": importPath, "source": source})
			return
		}
	}
	if err != nil {
		s.pineError(w, err)
		return
	}
	write(w, http.StatusOK, script)
}

func (s *Server) savePineScript(w http.ResponseWriter, r *http.Request) {
	var input pineScriptInput
	if !decode(w, r, &input) {
		return
	}
	if message := input.validate(); message != "" {
		fail(w, http.StatusBadRequest, message)
		return
	}
	ctx, uid := r.Context(), user(r).ID
	if r.Method == http.MethodPost {
		script, err := readPineScript(s.S.DB.QueryRow(ctx, `
			INSERT INTO pine_scripts(user_id, name, source, import_path)
			VALUES ($1, $2, $3, $4) RETURNING `+pineFields, uid, input.Name, input.Source, input.ImportPath))
		if err != nil {
			s.pineError(w, err)
			return
		}
		write(w, http.StatusCreated, script)
		return
	}
	if input.Revision < 1 {
		fail(w, http.StatusBadRequest, "更新腳本時請提供目前的 revision")
		return
	}

	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	tx, err := s.S.DB.Begin(ctx)
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer tx.Rollback(ctx)
	current, err := readPineScript(tx.QueryRow(ctx, "SELECT "+pineFields+" FROM pine_scripts WHERE user_id=$1 AND id=$2 FOR UPDATE", uid, id))
	if err != nil {
		s.pineError(w, err)
		return
	}
	if current.Revision != input.Revision {
		fail(w, http.StatusConflict, "腳本已被更新，請重新開啟後再儲存")
		return
	}
	if current.ImportPath != "" && (current.ImportPath != input.ImportPath || current.Source != input.Source) {
		fail(w, http.StatusConflict, "修改已保存的函式庫請另存為新版本")
		return
	}
	script, err := readPineScript(tx.QueryRow(ctx, `
		UPDATE pine_scripts SET name=$3, source=$4, import_path=$5, revision=revision+1, updated_at=now()
		WHERE user_id=$1 AND id=$2 RETURNING `+pineFields, uid, id, input.Name, input.Source, input.ImportPath))
	if err != nil {
		s.pineError(w, err)
		return
	}
	// The K線標籤 with this script show what it writes from now on.
	if _, err = tx.Exec(ctx, `UPDATE chart_tags SET source=$2,updated_at=now() WHERE script_id=$1 AND source<>$2`, id, script.Source); err != nil {
		s.dbError(w, err)
		return
	}
	if err = tx.Commit(ctx); err != nil {
		s.dbError(w, err)
		return
	}
	write(w, http.StatusOK, script)
}

func (s *Server) deletePineScript(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	result, err := s.S.DB.Exec(r.Context(), "DELETE FROM pine_scripts WHERE user_id=$1 AND id=$2", user(r).ID, id)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if result.RowsAffected() == 0 {
		s.pineError(w, pgx.ErrNoRows)
		return
	}
	write(w, http.StatusOK, map[string]bool{"ok": true})
}
