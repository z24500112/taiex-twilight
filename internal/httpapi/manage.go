package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"strings"
	"time"
	"twstock/internal/analysis"
	"twstock/internal/jobs"
	"twstock/internal/provider"
)

func (s *Server) rules(w http.ResponseWriter, r *http.Request) {
	rows, e := s.S.JSON(r.Context(), "SELECT to_jsonb(t) FROM rules t ORDER BY id DESC")
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"items": rows})
}
func (s *Server) ruleCreate(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name   string         `json:"name"`
		Params analysis.Rules `json:"params"`
	}
	if !decode(w, r, &body) {
		return
	}
	body.Name = strings.TrimSpace(body.Name)
	if body.Name == "" || len(body.Name) > 100 {
		fail(w, 400, "請填寫規則版本名稱")
		return
	}
	p := body.Params
	p.DirectionBasis = analysis.BrokerIntervalLotVersion
	for _, v := range []float64{p.HoldVolumeMin, p.LaunchVolumeMin, p.LaunchTrustMin, p.LaunchBrokerMin, p.ImproveBrokerMin, p.DirectionTrustMin} {
		if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > 1 {
			fail(w, 400, "門檻必須介於 0%～100%")
			return
		}
	}
	tx, e := s.S.DB.Begin(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer tx.Rollback(r.Context())
	b, _ := json.Marshal(p)
	var ruleID, jobID int64
	if e = tx.QueryRow(r.Context(), "INSERT INTO rules(name,params,created_by) VALUES($1,$2,$3) RETURNING id", body.Name, b, user(r).ID).Scan(&ruleID); e != nil {
		s.dbError(w, e)
		return
	}
	params, _ := json.Marshal(jobs.Params{RuleID: ruleID})
	if e = tx.QueryRow(r.Context(), "INSERT INTO jobs(kind,params,created_by,message) VALUES('recalculate',$1,$2,'新規則版本全歷史重算') RETURNING id", params, user(r).ID).Scan(&jobID); e != nil {
		s.dbError(w, e)
		return
	}
	if e = tx.Commit(r.Context()); e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 202, map[string]any{"rule_id": ruleID, "job_id": jobID})
}
func (s *Server) providers(w http.ResponseWriter, r *http.Request) {
	rows, e := s.S.JSON(r.Context(), `SELECT jsonb_build_object('id',id,'configured',encrypted_token<>'','token_mask',CASE WHEN encrypted_token<>'' THEN '••••••••' ELSE '' END,'enabled',enabled,
 'paid_enabled',paid_enabled,'requests_per_hour',requests_per_hour,'last_test',last_test,'updated_at',updated_at,'realtime_enabled',realtime_enabled,'sponsor_verified',sponsor_verified,'capabilities',capabilities,'official_limit',official_limit) FROM providers`)
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"items": rows})
}
func (s *Server) providerSave(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Token    *string `json:"token"`
		Enabled  bool    `json:"enabled"`
		Paid     bool    `json:"paid_enabled"`
		Limit    int     `json:"requests_per_hour"`
		Realtime *bool   `json:"realtime_enabled"`
	}
	if !decode(w, r, &body) {
		return
	}
	if body.Limit < 10 || body.Limit > 10000 {
		fail(w, 400, "每小時請求數需介於 10～10000")
		return
	}
	var enc *string
	if body.Token != nil {
		token := strings.TrimSpace(*body.Token)
		if len(token) > 8192 {
			fail(w, 400, "金鑰長度不正確")
			return
		}
		v, e := s.Vault.Encrypt(token)
		if e != nil {
			s.dbError(w, e)
			return
		}
		enc = &v
	}
	if body.Paid {
		var configured string
		if enc != nil {
			configured = *enc
		} else if err := s.S.DB.QueryRow(r.Context(), "SELECT encrypted_token FROM providers WHERE id='finmind'").Scan(&configured); err != nil {
			s.dbError(w, err)
			return
		}
		if configured == "" {
			fail(w, 400, "啟用付費主力前請先設定具訂閱權限的 Token")
			return
		}
	}
	_, e := s.S.DB.Exec(r.Context(), `UPDATE providers SET encrypted_token=COALESCE($1,encrypted_token),enabled=$2,paid_enabled=$3,requests_per_hour=$4,last_test=NULL,realtime_enabled=COALESCE($5,realtime_enabled),sponsor_verified=CASE WHEN $1::text IS NOT NULL THEN false ELSE sponsor_verified END,capabilities=CASE WHEN $1::text IS NOT NULL THEN '{}'::jsonb ELSE capabilities END,updated_at=now() WHERE id='finmind'`, enc, body.Enabled, body.Paid, body.Limit, body.Realtime)
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"ok": true})
}
func (s *Server) providerTest(w http.ResponseWriter, r *http.Request) {
	if s.limited(r.Context(), "provider:test", 3, time.Minute) {
		fail(w, 429, "連線測試過於頻繁，請稍後再試")
		return
	}
	result, e := s.VerifyProvider(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, result)
}

// VerifyProvider is shared by the authenticated endpoint and local administrator CLI.
// It returns only sanitized capability results, never decrypted credentials.
func (s *Server) VerifyProvider(ctx context.Context) (map[string]any, error) {
	var enc string
	var paid bool
	if e := s.S.DB.QueryRow(ctx, "SELECT encrypted_token,paid_enabled FROM providers WHERE id='finmind'").Scan(&enc, &paid); e != nil {
		return nil, e
	}
	token, e := s.Vault.Decrypt(enc)
	if e != nil {
		return nil, fmt.Errorf("本機主密鑰無法解密金鑰")
	}
	c := provider.New(token)
	c.Before = func(ctx context.Context) error { return provider.WaitBudget(ctx, s.S, true) }
	result := map[string]any{"tested_at": time.Now().UTC(), "paid_verified": false}
	rows, e := c.Fetch(ctx, "TaiwanStockPrice", "2330", "2021-10-27", "2021-10-27")
	result["free_ok"] = e == nil && len(rows) > 0
	if e != nil {
		result["message"] = e.Error()
	} else if len(rows) == 0 {
		result["message"] = "行情端點可連線，但驗證日期未回傳資料"
	} else {
		result["message"] = "免費行情連線成功"
	}
	result["free_message"] = result["message"]
	if paid {
		rows, e = c.Fetch(ctx, "TaiwanStockBrokerDailyConcentration", "2330", "2021-10-27", "2021-10-27")
		result["paid_verified"] = e == nil && len(rows) > 0
		if e != nil {
			result["paid_message"] = e.Error()
		} else if len(rows) == 0 {
			result["paid_message"] = "連線成功但無資料，尚未確認實際可用性"
		} else {
			result["paid_message"] = "付費主力資料已實測"
		}
	} else {
		result["paid_message"] = "未啟用付費主力，尚未完成付費連線實測"
	}
	if usage, err := c.Usage(ctx); err == nil {
		result["usage"] = usage
	}
	s.testSponsor(ctx, c, paid, result)
	data, _ := json.Marshal(result)
	if _, e = s.S.DB.Exec(ctx, "UPDATE providers SET last_test=$1 WHERE id='finmind'", data); e != nil {
		return nil, e
	}
	return result, nil
}

// jobOwnerInfo adds to a job row j who started it and, for a screening or a
// backtest, what it runs, so the data center tells members' tasks apart.
const jobOwnerInfo = `jsonb_build_object(
 'creator',(SELECT COALESCE(NULLIF(u.display_name,''),u.username) FROM users u WHERE u.id=j.created_by),
 'subject',CASE j.kind
  WHEN 'screening' THEN (SELECT jsonb_build_object('date',r.date,'start',r.range_start,'end',r.range_end,
    'symbols',CASE WHEN jsonb_typeof(r.definition->'symbols')='array' THEN jsonb_array_length(r.definition->'symbols') END)
    FROM screening_runs r WHERE r.job_id=j.id ORDER BY r.id DESC LIMIT 1)
  WHEN 'backtest' THEN (SELECT jsonb_build_object('strategy',st.name,'version',v.version,'combo',v.definition->'combo'->>'name','start',b.start_date,'end',b.end_date,
    'place',(SELECT i.place FROM backtest_batch_items i WHERE i.run_id=b.id),'of',(SELECT count(*) FROM backtest_batch_items i JOIN backtest_batch_items k ON k.batch_id=i.batch_id WHERE i.run_id=b.id))
    FROM backtests b JOIN strategy_versions v ON v.id=b.version_id JOIN strategies st ON st.id=v.strategy_id
    WHERE b.job_id=j.id ORDER BY b.id DESC LIMIT 1)
 END)`

// pineNotifyTask is a Pine 腳本通知 run x as a row of the task list: what it
// calculates, for whom and how far it is; mine says whether the viewer ($6)
// owns it and can open it on the 腳本通知 page.
const pineNotifyTask = `jsonb_build_object('id',x.id,'kind','pine_notify','state',x.state,'done',x.done,'total',x.total,
 'hits',x.hits,'errors',x.errors,'sample',x.sample,'origin',x.origin,'rule_id',x.rule_id,'error',x.error,'mine',x.user_id=$6,
 'created_by',x.user_id,'created_at',x.created_at,'started_at',x.started_at,'completed_at',x.completed_at,
 'updated_at',COALESCE(x.completed_at,x.started_at,x.created_at),
 'creator',(SELECT COALESCE(NULLIF(u.display_name,''),u.username) FROM users u WHERE u.id=x.user_id),
 'subject',jsonb_build_object('name',x.name,'date',x.trading_date))`

func (s *Server) jobs(w http.ResponseWriter, r *http.Request) {
	page := boundedInt(r.URL.Query().Get("page"), 1, 1, 100000)
	size := boundedInt(r.URL.Query().Get("page_size"), 10, 1, 100)
	state := r.URL.Query().Get("state")
	switch state {
	case "", "running", "waiting", "paused", "queued", "completed", "errors", "data_pending", "resolved":
	default:
		fail(w, http.StatusBadRequest, "不支援的工作狀態")
		return
	}
	// An administrator sees every member's screenings, backtests and Pine
	// 腳本通知 runs along with the system's jobs, and can list either alone; a
	// member sees their own.
	scope := r.URL.Query().Get("scope")
	switch scope {
	case "", "system", "user":
	default:
		fail(w, http.StatusBadRequest, "不支援的工作範圍")
		return
	}
	// A single statement keeps counts and page contents in the same database
	// snapshot. The list is ranked on a few columns and only the page's rows
	// are read whole: the fills read every job's params, 0.7 s over 173,000.
	rows, e := s.S.JSON(r.Context(), `WITH visible_jobs AS (
 SELECT id,kind,state,created_by,created_at,message,resolved_at,CASE state
  WHEN 'running' THEN 0 WHEN 'waiting' THEN 1 WHEN 'paused' THEN 2 WHEN 'queued' THEN 3
  WHEN 'completed' THEN 4 WHEN 'completed_with_errors' THEN 4
  WHEN 'needs_input' THEN 5
  ELSE 6 END AS status_order FROM jobs WHERE ($7 OR (kind IN ('backtest','screening') AND created_by=$6))
), ranked_jobs AS (
 SELECT * FROM visible_jobs WHERE $8::text='' OR ($8='user')=(kind IN ('backtest','screening'))
), filtered_jobs AS (
 SELECT * FROM ranked_jobs WHERE ($3::text='' OR state=$3 OR ($3='completed' AND state='completed_with_errors')
 OR ($3='errors' AND state IN ('needs_input','completed_with_errors') AND resolved_at IS NULL)
 OR ($3='resolved' AND resolved_at IS NOT NULL)
 OR ($3='data_pending' AND EXISTS(SELECT 1 FROM job_items i WHERE i.job_id=ranked_jobs.id AND i.state='pending' AND i.retry_kind IN ('source_missing','publication'))))
 AND ($4::text='' OR kind=$4) AND ($5::text='' OR id::text=$5 OR message ILIKE '%'||$5||'%')
), pine_runs AS (
 SELECT x.id,x.created_at,CASE x.state WHEN 'running' THEN 0 WHEN 'queued' THEN 3 WHEN 'completed' THEN 4 ELSE 6 END AS status_order
 FROM pine_notify_runs x WHERE ($7 OR x.user_id=$6) AND $8::text IN ('','user') AND ($4::text='' OR $4='pine_notify')
 AND ($3::text='' OR x.state=$3 OR ($3='errors' AND x.state='failed'))
 AND ($5::text='' OR x.id::text=$5 OR x.name ILIKE '%'||$5||'%')
), listed AS (
 SELECT 'job' AS source,id,created_at,status_order FROM filtered_jobs
 UNION ALL SELECT 'pine_notify',id,created_at,status_order FROM pine_runs
), counts AS (
 SELECT count(*)::int AS total FROM listed
), pagination AS (
 SELECT total, GREATEST(1,(total+$2::int-1)/$2::int) AS total_pages,
 LEAST($1::int,GREATEST(1,(total+$2::int-1)/$2::int)) AS page FROM counts
)
SELECT jsonb_build_object(
 'items',(SELECT COALESCE(jsonb_agg(CASE k.source
   WHEN 'job' THEN (SELECT to_jsonb(j) || `+jobOwnerInfo+` FROM (SELECT jobs.*,`+fillProgress("jobs")+` AS fill FROM jobs WHERE jobs.id=k.id) j)
   ELSE (SELECT `+pineNotifyTask+` FROM pine_notify_runs x WHERE x.id=k.id) END
   ORDER BY k.status_order,k.created_at DESC,k.id DESC),'[]'::jsonb)
   FROM (SELECT * FROM listed ORDER BY status_order,created_at DESC,id DESC LIMIT $2 OFFSET (p.page-1)*$2) k),
 'total',p.total,'page',p.page,'page_size',$2::int,'total_pages',p.total_pages,'state',$3::text,'server_time',clock_timestamp(),
 'active_job',(SELECT to_jsonb(j) FROM (SELECT jobs.*,`+fillProgress("jobs")+` AS fill FROM jobs WHERE jobs.id=(SELECT id FROM visible_jobs
   WHERE state IN ('running','needs_input','waiting','queued') AND (kind NOT IN ('backtest','screening') OR created_by=$6)
   ORDER BY status_order,id DESC LIMIT 1)) j)
) FROM pagination p`, page, size, state, r.URL.Query().Get("kind"), r.URL.Query().Get("q"), user(r).ID, user(r).admin(), scope)
	if e != nil {
		s.dbError(w, e)
		return
	}
	if user(r).admin() {
		pipelines, err := s.pipelineRows(r.Context())
		if err != nil {
			s.dbError(w, err)
			return
		}
		rows[0]["pipelines"] = pipelines
	}
	write(w, 200, rows[0])
}
func (s *Server) jobCreate(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Kind   string      `json:"kind"`
		Params jobs.Params `json:"params"`
	}
	if !decode(w, r, &body) {
		return
	}
	if body.Kind != "sync" && body.Kind != "recalculate" && body.Kind != "official" && body.Kind != "datasets" && body.Kind != "quality_audit" {
		fail(w, 400, "不支援的工作種類")
		return
	}
	for _, d := range []string{body.Params.Start, body.Params.End} {
		if d != "" && !analysis.ValidDate(d) {
			fail(w, 400, "日期格式需為 YYYY-MM-DD")
			return
		}
	}
	if body.Params.Start != "" && body.Params.End != "" && body.Params.Start > body.Params.End {
		fail(w, 400, "開始日不得晚於結束日")
		return
	}
	if len(body.Params.Symbols) > 10000 {
		fail(w, 400, "標的過多")
		return
	}
	if body.Params.Profile != "" && body.Params.Profile != "excel" && body.Params.Profile != "finmind" {
		fail(w, 400, "未知算法")
		return
	}
	if body.Kind == "official" && body.Params.End == "" {
		fail(w, 400, "官方核對需指定日期")
		return
	}
	for _, symbol := range body.Params.Symbols {
		var exists bool
		s.S.DB.QueryRow(r.Context(), "SELECT EXISTS(SELECT 1 FROM instruments WHERE symbol=$1 AND kind IN ('stock','etf'))", symbol).Scan(&exists)
		if !exists {
			fail(w, 400, fmt.Sprintf("找不到標的 %s", symbol))
			return
		}
	}
	uid := user(r).ID
	if body.Kind == "datasets" {
		s.queueDatasetJob(w, r, body.Params)
		return
	}
	id, e := s.S.Queue(r.Context(), body.Kind, body.Params, &uid)
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 202, jobResult(id))
}
func (s *Server) jobDetail(w http.ResponseWriter, r *http.Request) {
	jobID, e := id(r)
	if e != nil {
		fail(w, 400, "工作編號不正確")
		return
	}
	rows, e := s.S.JSON(r.Context(), "SELECT to_jsonb(j) || jsonb_build_object('fill',"+fillProgress("j")+") || "+jobOwnerInfo+" FROM jobs j WHERE id=$1 AND ($3 OR (kind IN ('backtest','screening') AND created_by=$2))", jobID, user(r).ID, user(r).admin())
	if e != nil {
		s.dbError(w, e)
		return
	}
	if len(rows) == 0 {
		fail(w, 404, "找不到工作")
		return
	}
	items, e := s.S.JSON(r.Context(), `SELECT to_jsonb(t) FROM(SELECT * FROM job_items WHERE job_id=$1 ORDER BY CASE state WHEN 'failed' THEN 0 WHEN 'unavailable' THEN 1 WHEN 'running' THEN 2 WHEN 'pending' THEN 3 WHEN 'superseded' THEN 4 ELSE 5 END,next_run,id DESC LIMIT 200)t`, jobID)
	if e != nil {
		s.dbError(w, e)
		return
	}
	summary, e := s.S.JSON(r.Context(), "SELECT jsonb_build_object('dataset',dataset,'status',state,'count',count(*),'rows',sum(row_count)) FROM job_items WHERE job_id=$1 GROUP BY dataset,state ORDER BY dataset,state", jobID)
	if e != nil {
		s.dbError(w, e)
		return
	}
	if e = s.enrichJob(r.Context(), rows[0]); e != nil {
		s.dbError(w, e)
		return
	}
	rows[0]["items"] = items
	rows[0]["summary"] = summary
	history, e := s.S.JSON(r.Context(), `SELECT to_jsonb(x) FROM(SELECT attempt,state,message,row_count,recorded_at FROM job_attempt_history WHERE job_id=$1 ORDER BY id DESC LIMIT 50)x`, jobID)
	if e != nil {
		s.dbError(w, e)
		return
	}
	rows[0]["attempt_history"] = history
	if user(r).admin() {
		recovery, err := s.S.JSON(r.Context(), `SELECT to_jsonb(r) FROM intraday_recovery r WHERE job_id=$1 ORDER BY gap_start`, jobID)
		if err != nil {
			s.dbError(w, err)
			return
		}
		rows[0]["intraday_recovery"] = recovery
	}
	rows[0]["server_time"] = time.Now().UTC()
	write(w, 200, rows[0])
}
func (s *Server) jobControl(w http.ResponseWriter, r *http.Request) {
	jobID, e := id(r)
	if e != nil {
		fail(w, 400, "工作編號不正確")
		return
	}
	var body struct {
		Action string `json:"action"`
	}
	if !decode(w, r, &body) {
		return
	}
	tx, e := s.S.DB.Begin(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer tx.Rollback(r.Context())
	var current string
	if e = tx.QueryRow(r.Context(), "SELECT state FROM jobs WHERE id=$1 AND ($3 OR (kind IN ('backtest','screening') AND created_by=$2)) FOR UPDATE", jobID, user(r).ID, user(r).admin()).Scan(&current); e != nil {
		fail(w, 404, "找不到工作")
		return
	}
	var isBacktest bool
	var resolved bool
	if e = tx.QueryRow(r.Context(), `SELECT resolved_at IS NOT NULL FROM jobs WHERE id=$1`, jobID).Scan(&resolved); e != nil {
		s.dbError(w, e)
		return
	}
	if resolved {
		fail(w, 409, "此異常已解除或由持續補抓工作接續，請查看目前工作")
		return
	}
	tx.QueryRow(r.Context(), "SELECT kind IN ('backtest','screening') FROM jobs WHERE id=$1", jobID).Scan(&isBacktest)
	if isBacktest && (current == "completed" || current == "completed_with_errors") {
		fail(w, 409, "已完成的研究工作不可修改，請建立新工作")
		return
	}
	switch body.Action {
	case "pause":
		if current == "completed" || current == "completed_with_errors" {
			fail(w, 409, "此工作已完成")
			return
		}
		_, e = tx.Exec(r.Context(), "UPDATE jobs SET state='paused',message='使用者暫停，已保存進度',updated_at=now() WHERE id=$1", jobID)
	case "resume", "retry":
		if current == "running" {
			fail(w, 409, "工作正在執行")
			return
		}
		if body.Action == "retry" {
			result, err := tx.Exec(r.Context(), `WITH due AS (
 UPDATE job_items i SET next_run=now() FROM release_repair_links l JOIN job_items orig ON orig.id=l.source_item_id
 WHERE orig.job_id=$1 AND i.id=l.repair_item_id AND i.state='pending' RETURNING i.job_id)
 UPDATE jobs SET next_run=now(),state=CASE WHEN state='waiting' THEN 'queued' ELSE state END WHERE id IN (SELECT job_id FROM due)`, jobID)
			if err != nil {
				s.dbError(w, err)
				return
			}
			if result.RowsAffected() > 0 {
				var other bool
				if err = tx.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM job_items WHERE job_id=$1 AND state IN ('failed','unavailable','no_data'))`, jobID).Scan(&other); err != nil {
					s.dbError(w, err)
					return
				}
				if !other {
					break
				}
			}
			_, e = tx.Exec(r.Context(), `UPDATE job_items SET state='pending',next_run=now(),
 attempts=CASE WHEN state='pending' THEN attempts ELSE 0 END,lease_until=NULL,execution_id=NULL
 WHERE job_id=$1 AND (state IN ('failed','unavailable','no_data') OR (state='pending' AND retry_kind<>''))`, jobID)
			if e != nil {
				s.dbError(w, e)
				return
			}
		}
		_, e = tx.Exec(r.Context(), "UPDATE jobs SET state='queued',next_run=now(),message='等待接續執行',updated_at=now() WHERE id=$1", jobID)
	default:
		fail(w, 400, "不支援的操作")
		return
	}
	if e != nil {
		s.dbError(w, e)
		return
	}
	if e = tx.Commit(r.Context()); e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"ok": true})
}
