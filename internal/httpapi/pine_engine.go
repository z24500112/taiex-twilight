package httpapi

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"path/filepath"

	"twstock/internal/pinenotify"
)

var pineEngines = map[string]string{pinenotify.EngineJavaScript: "原本的引擎", pinenotify.EngineRust: "Rust 引擎"}

// pineEngineGet serves the engine the Pine script notifications are
// calculated in (administrators only): the choice, whether the service has
// the Rust engine, and what the last whole run used.
func (s *Server) pineEngineGet(w http.ResponseWriter, r *http.Request) {
	var body json.RawMessage
	err := s.S.DB.QueryRow(r.Context(), `WITH setting AS (SELECT value,updated_at FROM settings WHERE key=$1),
		service AS (SELECT value,updated_at>now()-interval '2 minutes' alive FROM settings WHERE key='pine-notify-worker'),
		run AS (SELECT id,trading_date,done,started_at,completed_at FROM pine_notify_runs WHERE sample=0 AND state='completed' ORDER BY id DESC LIMIT 1)
		SELECT jsonb_build_object(
			'engine',coalesce((SELECT value->>'engine' FROM setting),$2::text),
			'updated_at',(SELECT updated_at FROM setting),
			'alive',coalesce((SELECT alive FROM service),false),
			'installed',coalesce((SELECT value->>'rust' FROM service),'')<>'',
			'last',(SELECT jsonb_build_object('date',trading_date,'started_at',started_at,'completed_at',completed_at,'done',done,
				'rust',(SELECT count(*) FROM pine_notify_results x WHERE x.run_id=run.id AND x.notes->>'engine'='rust')) FROM run))`,
		pinenotify.EngineSetting, pinenotify.EngineJavaScript).Scan(&body)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, body)
}

// pineEngineSave chooses it; the notification service follows from the next
// stock on.
func (s *Server) pineEngineSave(w http.ResponseWriter, r *http.Request) {
	if s.savePineEngine(w, r, pinenotify.EngineSetting, "pine_engine", "腳本通知引擎") {
		s.pineEngineGet(w, r)
	}
}

// savePineEngine keeps an administrator's choice and notes it in the audit log.
func (s *Server) savePineEngine(w http.ResponseWriter, r *http.Request, key, action, what string) bool {
	var b struct {
		Engine string `json:"engine"`
	}
	if !decode(w, r, &b) {
		return false
	}
	name, ok := pineEngines[b.Engine]
	if !ok {
		fail(w, 400, "請選擇"+what)
		return false
	}
	tx, err := s.S.DB.Begin(r.Context())
	if err != nil {
		s.dbError(w, err)
		return false
	}
	defer tx.Rollback(context.Background())
	if _, err = tx.Exec(r.Context(), `INSERT INTO settings(key,value,updated_at) VALUES($1,jsonb_build_object('engine',$2::text),now())
		ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`, key, b.Engine); err != nil {
		s.dbError(w, err)
		return false
	}
	if _, err = tx.Exec(r.Context(), `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$1,$3,$2)`, user(r).ID, what+"改為「"+name+"」", action); err != nil {
		s.dbError(w, err)
		return false
	}
	if err = tx.Commit(r.Context()); err != nil {
		s.dbError(w, err)
		return false
	}
	return true
}

// chartEngineSetting is the row of settings that says which engine the stock
// page's scripts run in, in the browsers that can run both. Without it they
// use the Rust one (user, 2026-12-26).
const chartEngineSetting = "pine-chart-engine"

// The files a page needs for the Rust engine. A page that cannot get them
// calculates with the original one (web/src/pine-engine.ts), so withholding
// them is all the setting takes.
var chartEngineFiles = map[string]bool{"/pine-engine.wasm": true, "/pine-rust-worker.js": true}

func (s *Server) chartEngineOff(ctx context.Context) bool {
	if s.S == nil {
		return false
	}
	var off bool
	err := s.S.DB.QueryRow(ctx, `SELECT coalesce((SELECT value->>'engine'=$2 FROM settings WHERE key=$1),false)`, chartEngineSetting, pinenotify.EngineJavaScript).Scan(&off)
	if err != nil && ctx.Err() == nil {
		log.Printf("pine chart engine: the setting cannot be read: %v", err)
	}
	return off
}

// pineChartEngineGet serves that choice, and whether this build has the engine.
func (s *Server) pineChartEngineGet(w http.ResponseWriter, r *http.Request) {
	var body json.RawMessage
	installed := true
	for name := range chartEngineFiles {
		_, err := os.Stat(filepath.Join(s.WebDir, name))
		installed = installed && err == nil
	}
	err := s.S.DB.QueryRow(r.Context(), `WITH setting AS (SELECT value,updated_at FROM settings WHERE key=$1)
		SELECT jsonb_build_object('engine',coalesce((SELECT value->>'engine' FROM setting),$2::text),'updated_at',(SELECT updated_at FROM setting),'installed',$3::boolean)`,
		chartEngineSetting, pinenotify.EngineRust, installed).Scan(&body)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, body)
}

func (s *Server) pineChartEngineSave(w http.ResponseWriter, r *http.Request) {
	if s.savePineEngine(w, r, chartEngineSetting, "pine_chart_engine", "進階分析引擎") {
		s.pineChartEngineGet(w, r)
	}
}
