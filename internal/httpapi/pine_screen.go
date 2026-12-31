package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/pinenotify"
	"twstock/internal/pinescreen"
	"twstock/internal/research"
)

// PineScreenReader answers the Pine Screener host's data reads with the same
// GET routes the stock page's Pine engine reads, as the run's owner.
func (s *Server) PineScreenReader() func(ctx context.Context, owner int64) (pinescreen.Reader, error) {
	mux := http.NewServeMux()
	for pattern, handler := range map[string]http.HandlerFunc{
		"GET /api/v1/prices/{symbol}":                          s.prices,
		"GET /api/v1/instruments/{symbol}":                     s.instrument,
		"GET /api/v1/pine-index/{symbol}":                      s.pineIndexBars,
		"GET /api/v1/realtime/quotes":                          s.realtimeQuotes,
		"GET /api/v1/realtime/candles/{symbol}/date":           s.candleDate,
		"GET /api/v1/realtime/candles/{symbol}":                s.realtimeCandles,
		"GET /api/v1/pine-tape/{symbol}":                       s.pineTape,
		"GET /api/v1/pine-adjustments/{symbol}":                s.pineAdjustments,
		"GET /api/v1/pine-calendar":                            s.pineCalendar,
		"GET /api/v1/pine-data/{symbol}":                       s.pineEventSeries,
		"GET /api/v1/pine-libraries/{author}/{name}/{version}": s.getPineScript,
	} {
		mux.HandleFunc(pattern, handler)
	}
	return func(ctx context.Context, owner int64) (pinescreen.Reader, error) {
		var u identity
		err := s.S.DB.QueryRow(ctx, `SELECT id,username,display_name,role,status,otp_status,auth_version,created_at
			FROM users WHERE id=$1 AND status='active'`, owner).Scan(&u.ID, &u.Username, &u.DisplayName, &u.Role, &u.Status, &u.OTPStatus, &u.AuthVersion, &u.CreatedAt)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("選股的帳號已停用")
		}
		if err != nil {
			return nil, err
		}
		return func(ctx context.Context, path string) (int, []byte) {
			r, err := http.NewRequestWithContext(context.WithValue(ctx, identityKey, u), "GET", "http://pine-screener/api/v1"+path, nil)
			if err != nil {
				return 400, []byte(`{"error":"資料請求格式不正確"}`)
			}
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, r)
			return w.Code, w.Body.Bytes()
		}, nil
	}
}

var (
	pineVersionSix   = regexp.MustCompile(`(?m)^\s*//\s*@version\s*=\s*6\s*$`)
	pineNotIndicator = regexp.MustCompile(`(?m)^\s*(?:strategy|library)\s*\(`)
)

// preparePineScreen copies the member's saved indicator into the run, as the
// run's own record of what it computed.
func (s *Server) preparePineScreen(w http.ResponseWriter, r *http.Request, q pgx.Tx, pine *research.PineScreen) (string, bool) {
	dir := s.PineDir
	if dir == "" {
		dir = s.WebDir
	}
	runtime, err := os.ReadFile(filepath.Join(dir, "pine-runtime.js"))
	if err != nil {
		fail(w, 404, "這個版本沒有 Pine 執行引擎，無法使用 Pine 選股器")
		return "", false
	}
	err = q.QueryRow(r.Context(), `SELECT name,source FROM pine_scripts WHERE id=$1 AND user_id=$2`, pine.ScriptID, user(r).ID).Scan(&pine.Name, &pine.Source)
	if errors.Is(err, pgx.ErrNoRows) {
		fail(w, 404, "找不到這份腳本")
		return "", false
	}
	if err != nil {
		s.dbError(w, err)
		return "", false
	}
	if !pineVersionSix.MatchString(pine.Source) {
		fail(w, 400, "Pine 選股器只接受 //@version=6 的指標")
		return "", false
	}
	if pineNotIndicator.MatchString(pine.Source) {
		fail(w, 400, "Pine 選股器只接受指標，不接受策略與函式庫")
		return "", false
	}
	sum := sha256.Sum256(runtime)
	return "pine:" + hex.EncodeToString(sum[:]), true
}

// pineScreenRuns lists the member's Pine Screener runs, newest first: the
// latest twenty, or with ?all=1 up to five hundred, for deleting them.
func (s *Server) pineScreenRuns(w http.ResponseWriter, r *http.Request) {
	limit := 20
	if r.URL.Query().Get("all") == "1" {
		limit = 500
	}
	items, err := s.S.JSON(r.Context(), `SELECT jsonb_build_object('id',s.id,'date',s.date,'created_at',s.created_at,
		'name',s.definition->'pine'->>'name','timeframe',s.definition->'pine'->>'timeframe','state',j.state,'done',j.done,'total',j.total)
		FROM screening_runs s LEFT JOIN jobs j ON j.id=s.job_id
		WHERE s.user_id=$1 AND s.definition ? 'pine' ORDER BY s.id DESC LIMIT $2`, user(r).ID, limit)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"items": items})
}

// pineScreenResults returns every stock of one Pine Screener run at once: the
// page filters, sorts and exports them, as TradingView's Pine Screener does
// with the symbols it scanned.
func (s *Server) pineScreenResults(w http.ResponseWriter, r *http.Request) {
	runs, err := s.S.JSON(r.Context(), `SELECT jsonb_build_object('id',s.id,'date',s.date,'requested_date',s.requested_date,
		'engine_version',s.engine_version,'completed_at',s.completed_at,'created_at',s.created_at,
		'pine',(s.definition->'pine')-'source','scope',s.definition-'pine'-'condition'-'sort'-'descending',
		'job_id',j.id,'state',j.state,'done',j.done,'total',j.total,'message',j.message)
		FROM screening_runs s LEFT JOIN jobs j ON j.id=s.job_id
		WHERE s.id::text=$1 AND s.user_id=$2 AND s.definition ? 'pine'`, r.PathValue("id"), user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if len(runs) == 0 {
		fail(w, 404, "找不到這次 Pine 選股")
		return
	}
	items, err := s.S.JSON(r.Context(), `SELECT payload FROM screening_results WHERE run_id=$1::text::bigint ORDER BY symbol`, r.PathValue("id"))
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"run": runs[0], "items": items})
}

// pineScriptInputs lists a saved indicator's inputs for the Pine Screener's
// settings. The Pine engine on the server compiles the script, so the page
// does not need the engine: it works in builds without the Pine workspace.
func (s *Server) pineScriptInputs(w http.ResponseWriter, r *http.Request) {
	var source string
	err := s.S.DB.QueryRow(r.Context(), `SELECT source FROM pine_scripts WHERE id::text=$1 AND user_id=$2`, r.PathValue("id"), user(r).ID).Scan(&source)
	if errors.Is(err, pgx.ErrNoRows) {
		fail(w, 404, "找不到這份腳本")
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	s.pineInputsOnce.Do(func() {
		dir := s.PineDir
		if dir == "" {
			dir = s.WebDir
		}
		script := filepath.Join(dir, "pine-screen-host.cjs")
		if _, err := os.Stat(script); err != nil {
			return
		}
		node := os.Getenv("PINE_NODE")
		if node == "" {
			node = "node"
		}
		s.pineInputs = &pinescreen.Host{Node: node, Script: script, Limit: time.Minute,
			Args: pinenotify.NodeArgs(context.Background(), node, dir)}
		s.pineInputsRead = s.PineScreenReader()
	})
	if s.pineInputs == nil {
		fail(w, 404, "這個版本沒有 Pine 執行引擎，無法讀取腳本參數")
		return
	}
	read, err := s.pineInputsRead(r.Context(), user(r).ID)
	if err != nil {
		fail(w, 403, err.Error())
		return
	}
	prepared, err := s.pineInputs.Prepare(r.Context(), source, read)
	if err != nil {
		log.Printf("pine inputs: %v", err)
		fail(w, 503, "Pine 執行環境暫時無法使用，請稍後再試")
		return
	}
	if prepared.Error != "" {
		fail(w, 422, prepared.Error)
		return
	}
	write(w, 200, map[string]any{"inputs": prepared.Inputs})
}
