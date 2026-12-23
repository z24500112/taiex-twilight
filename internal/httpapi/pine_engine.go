package httpapi

import (
	"context"
	"encoding/json"
	"net/http"

	"twstock/internal/pinenotify"
)

var pineEngineModes = map[string]string{
	pinenotify.ModeAuto:       "自動",
	pinenotify.ModeJavaScript: "只用原本的引擎",
	pinenotify.ModeRust:       "全部優先用 Rust",
}

// pineEngineGet serves the engine the Pine script notifications are
// calculated in (administrators only): the choice, whether the service has
// the Rust engine, how many scripts it takes, and what the last whole run used.
func (s *Server) pineEngineGet(w http.ResponseWriter, r *http.Request) {
	var body json.RawMessage
	err := s.S.DB.QueryRow(r.Context(), `WITH setting AS (SELECT value,updated_at FROM settings WHERE key=$1),
		service AS (SELECT value,updated_at>now()-interval '2 minutes' alive FROM settings WHERE key='pine-notify-worker'),
		rules AS (SELECT r.enabled,coalesce((SELECT value->>'engine'=(SELECT value->>'rust' FROM service) AND value->'scripts' ? encode(sha256(convert_to(r.source,'UTF8')),'hex') FROM setting),false) compared
			FROM pine_notify_rules r),
		run AS (SELECT id,trading_date,total,done,started_at,completed_at FROM pine_notify_runs WHERE sample=0 AND state='completed' ORDER BY id DESC LIMIT 1)
		SELECT jsonb_build_object(
			'mode',coalesce((SELECT value->>'mode' FROM setting),'auto'),
			'updated_at',(SELECT updated_at FROM setting WHERE value ? 'mode'),
			'alive',coalesce((SELECT alive FROM service),false),
			'rust',left(coalesce((SELECT value->>'rust' FROM service),''),12),
			'scripts',(SELECT jsonb_build_object('total',count(*),'enabled',count(*) FILTER(WHERE enabled),'compared',count(*) FILTER(WHERE compared),
				'enabled_compared',count(*) FILTER(WHERE enabled AND compared)) FROM rules),
			'last',(SELECT jsonb_build_object('date',trading_date,'started_at',started_at,'completed_at',completed_at,'done',done,
				'rust',(SELECT count(*) FROM pine_notify_results x WHERE x.run_id=run.id AND x.notes->>'engine'='rust')) FROM run))`, pinenotify.EngineSetting).Scan(&body)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, body)
}

// pineEngineSave chooses it. The scripts compared so far are kept, and the
// notification service follows from the next stock on.
func (s *Server) pineEngineSave(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Mode string `json:"mode"`
	}
	if !decode(w, r, &b) {
		return
	}
	name, ok := pineEngineModes[b.Mode]
	if !ok {
		fail(w, 400, "請選擇腳本通知的引擎")
		return
	}
	tx, err := s.S.DB.Begin(r.Context())
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer tx.Rollback(context.Background())
	if _, err = tx.Exec(r.Context(), `INSERT INTO settings(key,value,updated_at) VALUES($1,jsonb_build_object('mode',$2::text),now())
		ON CONFLICT(key) DO UPDATE SET value=settings.value||excluded.value,updated_at=now()`, pinenotify.EngineSetting, b.Mode); err != nil {
		s.dbError(w, err)
		return
	}
	if _, err = tx.Exec(r.Context(), `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$1,'pine_engine',$2)`, user(r).ID, "腳本通知引擎改為「"+name+"」"); err != nil {
		s.dbError(w, err)
		return
	}
	if err = tx.Commit(r.Context()); err != nil {
		s.dbError(w, err)
		return
	}
	s.pineEngineGet(w, r)
}
