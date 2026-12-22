package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"twstock/internal/pinenotify"
	"twstock/internal/research"
)

// The Pine script notifications of a member: an indicator, a stock scope and
// the phrases to be mailed about. The worker (internal/pinenotify) reads the
// script's texts, calculates each trading day and sends the mail; these
// routes only keep what the member chose and show what was calculated.

type pineNotifyInput struct {
	Name       string              `json:"name"`
	ScriptID   *int64              `json:"script_id"`
	Source     string              `json:"source"`
	Bars       int                 `json:"bars"`
	Universe   pinenotify.Universe `json:"universe"`
	Markers    []string            `json:"markers"`
	NotifyAll  bool                `json:"notify_all"`
	Trigger    string              `json:"trigger_mode"`
	SendEmpty  bool                `json:"send_empty"`
	Enabled    bool                `json:"enabled"`
	normalized []string
}

func (in *pineNotifyInput) validate() error {
	in.Name = strings.TrimSpace(in.Name)
	// The name is the mail's subject line.
	if n := utf8.RuneCountInString(in.Name); n < 1 || n > 60 || strings.ContainsAny(in.Name, "\r\n\t") {
		return fmt.Errorf("請填寫通知名稱：單行，最多 60 個字")
	}
	if err := pinenotify.CheckSource(in.Source); err != nil {
		return err
	}
	if in.Bars == 0 {
		in.Bars = pinenotify.DefaultBars
	}
	if in.Bars < 100 || in.Bars > 5000 {
		return fmt.Errorf("計算根數須在 100 到 5000 之間")
	}
	if err := in.Universe.Validate(); err != nil {
		return err
	}
	if in.Trigger != "prices" && in.Trigger != "postclose" {
		return fmt.Errorf("請選擇寄送時機")
	}
	markers, err := pinenotify.CleanMarkers(in.Markers)
	if err != nil {
		return err
	}
	in.normalized = markers
	if in.Enabled && !in.NotifyAll && len(markers) == 0 {
		return fmt.Errorf("請至少勾選一個要通知的標記文字，或選擇不篩選")
	}
	return nil
}

const pineNotifyRule = `jsonb_build_object('id',r.id,'name',r.name,'script_id',r.script_id,'bars',r.bars,'universe',r.universe,'markers',r.markers,
	'notify_all',r.notify_all,'trigger_mode',r.trigger_mode,'send_empty',r.send_empty,'enabled',r.enabled,'armed_at',r.armed_at,
	'analysis_state',r.analysis_state,'created_at',r.created_at,'updated_at',r.updated_at,
	'last_run',(SELECT ` + pineNotifyRun + ` FROM pine_notify_runs x WHERE x.rule_id=r.id ORDER BY x.id DESC LIMIT 1))`

const pineNotifyRun = `jsonb_build_object('id',x.id,'rule_id',x.rule_id,'trading_date',x.trading_date,'origin',x.origin,'state',x.state,'sample',x.sample,
	'total',x.total,'done',x.done,'hits',x.hits,'errors',x.errors,'error',x.error,'send_mail',x.send_mail,'mail_state',x.mail_state,
	'mail_error',x.mail_error,'mailed_to',x.mailed_to,'mailed_at',x.mailed_at,'created_at',x.created_at,'started_at',x.started_at,'completed_at',x.completed_at)`

func pineNotifyID(r *http.Request) int64 {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	return id
}

// pineNotifyService tells the page whether the worker is up and has the Pine
// engine: without it a script is never read and nothing is calculated.
func (s *Server) pineNotifyService(ctx context.Context) map[string]any {
	service := map[string]any{"alive": false, "engine": false}
	var alive, engine bool
	if err := s.S.DB.QueryRow(ctx, `SELECT updated_at>now()-interval '2 minutes',coalesce((value->>'engine')::boolean,false) FROM settings WHERE key='pine-notify-worker'`).Scan(&alive, &engine); err == nil {
		service["alive"], service["engine"] = alive, alive && engine
	}
	return service
}

func (s *Server) pineNotifyRules(w http.ResponseWriter, r *http.Request) {
	u := user(r)
	items, err := s.S.JSON(r.Context(), `SELECT `+pineNotifyRule+` FROM pine_notify_rules r WHERE r.user_id=$1 ORDER BY r.id`, u.ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	date, _ := research.ScreenDate(r.Context(), s.S, "")
	write(w, 200, map[string]any{"items": items, "date": date, "service": s.pineNotifyService(r.Context()),
		"limits": map[string]int{"rules": pinenotify.MaxRules, "enabled": pinenotify.MaxEnabled, "markers": pinenotify.MaxMarkers,
			"trial": pinenotify.TrialStocks, "max_trial": pinenotify.MaxTrial},
		"email": map[string]any{"address": u.Email, "verified": u.Email != nil && u.EmailVerifiedAt != nil}})
}

func (s *Server) pineNotifyRuleJSON(ctx context.Context, w http.ResponseWriter, status int, uid, id int64) {
	rows, err := s.S.JSON(ctx, `SELECT `+pineNotifyRule+`||jsonb_build_object('source',r.source,'analysis',r.analysis) FROM pine_notify_rules r WHERE r.id=$1 AND r.user_id=$2`, id, uid)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if len(rows) == 0 {
		fail(w, 404, "找不到這個通知")
		return
	}
	write(w, status, rows[0])
}

func (s *Server) pineNotifyRuleGet(w http.ResponseWriter, r *http.Request) {
	s.pineNotifyRuleJSON(r.Context(), w, 200, user(r).ID, pineNotifyID(r))
}

func (s *Server) pineNotifyRuleSave(w http.ResponseWriter, r *http.Request) {
	var in pineNotifyInput
	if !decode(w, r, &in) {
		return
	}
	if err := in.validate(); err != nil {
		fail(w, 400, err.Error())
		return
	}
	ctx, u := r.Context(), user(r)
	tx, err := s.S.DB.Begin(ctx)
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	// One member's notifications are counted under a lock, so two requests cannot both take the last place.
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(7712308, $1::int)`, int32(u.ID)); err != nil {
		s.dbError(w, err)
		return
	}
	if in.ScriptID != nil {
		var owned bool
		if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pine_scripts WHERE id=$1 AND user_id=$2)`, *in.ScriptID, u.ID).Scan(&owned); err != nil {
			s.dbError(w, err)
			return
		}
		if !owned {
			fail(w, 404, "找不到這份腳本")
			return
		}
	}
	id, wasEnabled, source, state := pineNotifyID(r), false, "", ""
	if r.Method == http.MethodPut {
		err = tx.QueryRow(ctx, `SELECT enabled,source,analysis_state FROM pine_notify_rules WHERE id=$1 AND user_id=$2 FOR UPDATE`, id, u.ID).Scan(&wasEnabled, &source, &state)
		if errors.Is(err, pgx.ErrNoRows) {
			fail(w, 404, "找不到這個通知")
			return
		}
		if err != nil {
			s.dbError(w, err)
			return
		}
	} else {
		var count int
		if err = tx.QueryRow(ctx, `SELECT count(*) FROM pine_notify_rules WHERE user_id=$1`, u.ID).Scan(&count); err != nil {
			s.dbError(w, err)
			return
		}
		if count >= pinenotify.MaxRules {
			fail(w, 409, fmt.Sprintf("每位會員最多保存 %d 個通知", pinenotify.MaxRules))
			return
		}
	}
	changed := source != in.Source
	if in.Enabled && !wasEnabled {
		if u.Email == nil || u.EmailVerifiedAt == nil {
			fail(w, 409, "啟用通知前，請先在「我的帳號」驗證 Email")
			return
		}
		if !changed && state == "failed" {
			fail(w, 409, "這份腳本無法編譯，請先修正再啟用")
			return
		}
		var enabled int
		if err = tx.QueryRow(ctx, `SELECT count(*) FROM pine_notify_rules WHERE user_id=$1 AND enabled AND id<>$2`, u.ID, id).Scan(&enabled); err != nil {
			s.dbError(w, err)
			return
		}
		if enabled >= pinenotify.MaxEnabled {
			fail(w, 409, fmt.Sprintf("最多同時啟用 %d 個通知：每個通知每天都要計算整個股票範圍", pinenotify.MaxEnabled))
			return
		}
	}
	status := 200
	if r.Method == http.MethodPut {
		// A notification switched on waits for the next day to complete; an
		// edited script is read again before its texts are shown.
		_, err = tx.Exec(ctx, `UPDATE pine_notify_rules SET name=$3,script_id=$4,source=$5,bars=$6,universe=$7,markers=$8,notify_all=$9,trigger_mode=$10,
			send_empty=$11,enabled=$12,armed_at=CASE WHEN NOT $12 THEN NULL WHEN enabled THEN armed_at ELSE now() END,
			analysis=CASE WHEN $13 THEN NULL ELSE analysis END,analysis_state=CASE WHEN $13 THEN 'pending' ELSE analysis_state END,updated_at=now()
			WHERE id=$1 AND user_id=$2`, id, u.ID, in.Name, in.ScriptID, in.Source, in.Bars, in.Universe, in.normalized, in.NotifyAll, in.Trigger, in.SendEmpty, in.Enabled, changed)
	} else {
		status = 201
		err = tx.QueryRow(ctx, `INSERT INTO pine_notify_rules(user_id,name,script_id,source,bars,universe,markers,notify_all,trigger_mode,send_empty,enabled,armed_at)
			VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,CASE WHEN $11 THEN now() END) RETURNING id`, u.ID, in.Name, in.ScriptID, in.Source, in.Bars, in.Universe,
			in.normalized, in.NotifyAll, in.Trigger, in.SendEmpty, in.Enabled).Scan(&id)
	}
	if err == nil {
		err = tx.Commit(ctx)
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	s.pineNotifyRuleJSON(ctx, w, status, u.ID, id)
}

func (s *Server) pineNotifyRuleDelete(w http.ResponseWriter, r *http.Request) {
	tag, err := s.S.DB.Exec(r.Context(), `DELETE FROM pine_notify_rules WHERE id=$1 AND user_id=$2`, pineNotifyID(r), user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if tag.RowsAffected() == 0 {
		fail(w, 404, "找不到這個通知")
		return
	}
	write(w, 200, map[string]bool{"ok": true})
}

// pineNotifyAnalyze has the worker read the script's texts once more.
func (s *Server) pineNotifyAnalyze(w http.ResponseWriter, r *http.Request) {
	tag, err := s.S.DB.Exec(r.Context(), `UPDATE pine_notify_rules SET analysis_state='pending',updated_at=now() WHERE id=$1 AND user_id=$2`, pineNotifyID(r), user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if tag.RowsAffected() == 0 {
		fail(w, 404, "找不到這個通知")
		return
	}
	s.pineNotifyRuleJSON(r.Context(), w, 202, user(r).ID, pineNotifyID(r))
}

// pineNotifyUniverse counts a scope's stocks on the latest trading day.
func (s *Server) pineNotifyUniverse(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Universe pinenotify.Universe `json:"universe"`
	}
	if !decode(w, r, &in) {
		return
	}
	if err := in.Universe.Validate(); err != nil {
		fail(w, 400, err.Error())
		return
	}
	date, err := research.ScreenDate(r.Context(), s.S, "")
	if err != nil {
		fail(w, 409, err.Error())
		return
	}
	stocks, err := research.ScreenUniverse(r.Context(), s.S.DB, in.Universe.Definition(), date, user(r).ID, nil)
	if err != nil {
		s.dbError(w, err)
		return
	}
	unknown := []string{}
	for _, stock := range stocks {
		if stock.Market == "unknown" {
			unknown = append(unknown, stock.Symbol)
		}
	}
	write(w, 200, map[string]any{"date": date, "total": len(stocks) - len(unknown), "unknown": unknown})
}

// pineNotifyRunStart queues a calculation of the latest trading day now: the
// whole scope, or a trial of its first stocks.
func (s *Server) pineNotifyRunStart(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Mail   bool `json:"mail"`
		Sample int  `json:"sample"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.Sample < 0 || in.Sample > pinenotify.MaxTrial {
		fail(w, 400, fmt.Sprintf("抽樣試跑最多 %d 檔", pinenotify.MaxTrial))
		return
	}
	ctx, u := r.Context(), user(r)
	date, err := research.ScreenDate(ctx, s.S, "")
	if err != nil {
		fail(w, 409, err.Error())
		return
	}
	if in.Mail && (u.Email == nil || u.EmailVerifiedAt == nil) {
		fail(w, 409, "寄信前，請先在「我的帳號」驗證 Email")
		return
	}
	tx, err := s.S.DB.Begin(ctx)
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(7712308, $1::int)`, int32(u.ID)); err != nil {
		s.dbError(w, err)
		return
	}
	var markers []string
	var all bool
	err = tx.QueryRow(ctx, `SELECT markers,notify_all FROM pine_notify_rules WHERE id=$1 AND user_id=$2`, pineNotifyID(r), u.ID).Scan(&markers, &all)
	if errors.Is(err, pgx.ErrNoRows) {
		fail(w, 404, "找不到這個通知")
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	// One calculation of a notification at a time, and one whole scope per member.
	var same, whole int
	if err = tx.QueryRow(ctx, `SELECT count(*) FILTER (WHERE rule_id=$2),count(*) FILTER (WHERE sample=0) FROM pine_notify_runs
		WHERE user_id=$1 AND state IN ('queued','running') AND origin='manual'`, u.ID, pineNotifyID(r)).Scan(&same, &whole); err != nil {
		s.dbError(w, err)
		return
	}
	if same > 0 {
		fail(w, 409, "這個通知已有執行中的計算，請等它完成或取消")
		return
	}
	if in.Sample == 0 && whole > 0 {
		fail(w, 409, "你已有一個整個範圍的計算在執行，請等它完成或取消")
		return
	}
	var id int64
	err = tx.QueryRow(ctx, `INSERT INTO pine_notify_runs(rule_id,user_id,trading_date,origin,name,source,bars,universe,markers,notify_all,send_mail,send_empty,sample)
		SELECT id,user_id,$3::date,'manual',name,source,bars,universe,markers,notify_all,$4,true,$5 FROM pine_notify_rules WHERE id=$1 AND user_id=$2 RETURNING id`,
		pineNotifyID(r), u.ID, date, in.Mail, in.Sample).Scan(&id)
	if err == nil {
		err = tx.Commit(ctx)
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 202, map[string]any{"id": id, "date": date})
}

func (s *Server) pineNotifyRuns(w http.ResponseWriter, r *http.Request) {
	items, err := s.S.JSON(r.Context(), `SELECT `+pineNotifyRun+` FROM pine_notify_runs x WHERE x.rule_id=$1 AND x.user_id=$2 ORDER BY x.id DESC LIMIT 40`, pineNotifyID(r), user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"items": items})
}

// pineNotifyReadRun loads a run to read: the member's own, or any member's
// for an administrator, who reads every member's task results from the data
// center (user, 2026-12-21). It answers 404 for another's otherwise.
func (s *Server) pineNotifyReadRun(w http.ResponseWriter, r *http.Request) (pinenotify.Run, []pinenotify.Row, bool) {
	run, err := pinenotify.LoadRun(r.Context(), s.S.DB, pineNotifyID(r))
	if errors.Is(err, pgx.ErrNoRows) || err == nil && run.UserID != user(r).ID && !user(r).admin() {
		fail(w, 404, "找不到這次執行")
		return run, nil, false
	}
	if err != nil {
		s.dbError(w, err)
		return run, nil, false
	}
	rows, err := pinenotify.LoadRows(r.Context(), s.S.DB, run)
	if err != nil {
		s.dbError(w, err)
		return run, nil, false
	}
	return run, rows, true
}

// pineNotifyRun shows one calculation: the stocks listed, the stocks to read
// with care, and every phrase the script drew that day with its stocks'
// count, which is how a member finds the phrases worth ticking.
func (s *Server) pineNotifyRun(w http.ResponseWriter, r *http.Request) {
	run, rows, ok := s.pineNotifyReadRun(w, r)
	if !ok {
		return
	}
	header, err := s.S.JSON(r.Context(), `SELECT `+pineNotifyRun+`||jsonb_build_object('name',x.name,'bars',x.bars,'markers',x.markers,'notify_all',x.notify_all,
		'universe',x.universe,'runtime',x.runtime,'mine',x.user_id=$2,
		'owner',(SELECT COALESCE(NULLIF(u.display_name,''),u.username) FROM users u WHERE u.id=x.user_id)) FROM pine_notify_runs x WHERE x.id=$1`, run.ID, user(r).ID)
	if err != nil || len(header) == 0 {
		s.dbError(w, errors.Join(err, pgx.ErrNoRows))
		return
	}
	listed, careful, counts := []map[string]any{}, []map[string]any{}, map[string]int{}
	for _, row := range rows {
		for _, line := range pinenotify.Lines(row.Texts) {
			counts[line]++
		}
		item := map[string]any{"symbol": row.Symbol, "name": row.Name, "market": row.Market, "industry": row.Industry, "close": row.Close, "change": row.Change, "volume": row.Volume}
		if len(row.Matched) > 0 {
			item["matched"], item["texts"] = row.Matched, row.Texts
			listed = append(listed, item)
		}
		if row.Status != "ok" || len(row.Notes.MissingMinutes) > 0 {
			careful = append(careful, map[string]any{"symbol": row.Symbol, "name": row.Name, "status": row.Status, "error": row.Error, "missing_minutes": row.Notes.MissingMinutes})
		}
	}
	phrases := make([]map[string]any, 0, len(counts))
	for text, count := range counts {
		phrases = append(phrases, map[string]any{"text": text, "stocks": count})
	}
	sort.Slice(phrases, func(a, b int) bool {
		if phrases[a]["stocks"] != phrases[b]["stocks"] {
			return phrases[a]["stocks"].(int) > phrases[b]["stocks"].(int)
		}
		return phrases[a]["text"].(string) < phrases[b]["text"].(string)
	})
	if len(phrases) > 500 {
		phrases = phrases[:500]
	}
	summary := pinenotify.Summarize(rows)
	write(w, 200, map[string]any{"run": header[0], "listed": listed, "careful": careful, "phrases": phrases,
		"summary": map[string]int{"listed": summary.Listed, "drawn": summary.Drawn, "stale": summary.Stale, "failed": summary.Failed, "missing_minutes": summary.MissingMinutes}})
}

func (s *Server) pineNotifyRunCancel(w http.ResponseWriter, r *http.Request) {
	tag, err := s.S.DB.Exec(r.Context(), `UPDATE pine_notify_runs SET state='cancelled',completed_at=now(),lease_until=NULL,mail_state='skipped'
		WHERE id=$1 AND user_id=$2 AND state IN ('queued','running')`, pineNotifyID(r), user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if tag.RowsAffected() == 0 {
		fail(w, 409, "這次執行已經結束")
		return
	}
	write(w, 200, map[string]bool{"ok": true})
}

// pineNotifyRunMail sends a finished run's mail again, or for the first time
// when it was calculated without mail.
func (s *Server) pineNotifyRunMail(w http.ResponseWriter, r *http.Request) {
	u := user(r)
	if u.Email == nil || u.EmailVerifiedAt == nil {
		fail(w, 409, "寄信前，請先在「我的帳號」驗證 Email")
		return
	}
	tag, err := s.S.DB.Exec(r.Context(), `UPDATE pine_notify_runs SET send_mail=true,send_empty=true,mail_state='pending',mail_attempts=0,mail_next=now(),mail_error=''
		WHERE id=$1 AND user_id=$2 AND state='completed' AND sample=0 AND mail_state<>'pending'`, pineNotifyID(r), u.ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if tag.RowsAffected() == 0 {
		fail(w, 409, "只有已完成的整個範圍計算可以寄信")
		return
	}
	write(w, 202, map[string]bool{"ok": true})
}

func (s *Server) pineNotifyRunExport(w http.ResponseWriter, r *http.Request) {
	run, rows, ok := s.pineNotifyReadRun(w, r)
	if !ok {
		return
	}
	if run.State != "completed" {
		fail(w, 409, "這次執行還沒有完成")
		return
	}
	book, err := pinenotify.Workbook(run, rows)
	if err != nil {
		s.dbError(w, err)
		return
	}
	w.Header().Set("Content-Type", pinenotify.WorkbookType)
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, pinenotify.FileName(run)))
	w.Header().Set("Content-Length", strconv.Itoa(len(book)))
	w.Write(book)
}
