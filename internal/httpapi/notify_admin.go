package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/notify"
)

// 通知管理 (user, 2026-12-26), for administrators: every member's browsers,
// Telegram chats and Discord webhooks with how each is doing, stopping one or
// sending it a test, and what was sent to every member, the mails too. Tokens,
// webhook and push addresses, chat ids and mail addresses stay on the server.

// adminBindings are the browsers and the channels of all members as one list.
const adminBindings = `(SELECT id,user_id,'browser' kind,'' via,label,'' hint,created_at,last_success_at,failures,last_error,disabled_at,stopped_at,stopped_by FROM notify_subscriptions
	UNION ALL SELECT id,user_id,kind,via,label,hint,created_at,last_success_at,failures,last_error,disabled_at,stopped_at,stopped_by FROM notify_channels)`

// bindingState: stopped by an administrator, off by itself after failures or
// a refusal, failing lately, fine, or never sent to.
const bindingState = `CASE WHEN b.stopped_at IS NOT NULL THEN 'stopped' WHEN b.disabled_at IS NOT NULL THEN 'off'
	WHEN b.failures>0 THEN 'failing' WHEN b.last_success_at IS NOT NULL THEN 'ok' ELSE 'new' END`

func (s *Server) adminNotifyBindings(w http.ResponseWriter, r *http.Request) {
	ctx, query := r.Context(), r.URL.Query()
	q, kind, show := strings.TrimSpace(query.Get("q")), query.Get("kind"), query.Get("show")
	page, size := boundedInt(query.Get("page"), 1, 1, 100000), boundedInt(query.Get("page_size"), 50, 1, 100)
	methods, err := s.S.JSON(ctx, `SELECT jsonb_build_object('kind',k.kind,'members',count(DISTINCT b.user_id),'total',count(b.id),
		'ok',count(b.id) FILTER (WHERE `+bindingState+` IN ('ok','new')),
		'failing',count(b.id) FILTER (WHERE `+bindingState+`='failing'),
		'off',count(b.id) FILTER (WHERE `+bindingState+`='off'),
		'stopped',count(b.id) FILTER (WHERE `+bindingState+`='stopped'))
		FROM unnest(ARRAY['browser','telegram','discord']) WITH ORDINALITY k(kind,n) LEFT JOIN `+adminBindings+` b ON b.kind=k.kind GROUP BY k.kind,k.n ORDER BY k.n`)
	if err != nil {
		s.dbError(w, err)
		return
	}
	// The members asked for: by name, by a way they set up, with a problem or with nothing at all.
	members := ` FROM users u WHERE ($1='' OR u.username ILIKE '%'||$1||'%' OR u.display_name ILIKE '%'||$1||'%')
		AND ($2='' OR EXISTS(SELECT 1 FROM ` + adminBindings + ` b WHERE b.user_id=u.id AND b.kind=$2))
		AND ($3<>'problem' OR EXISTS(SELECT 1 FROM ` + adminBindings + ` b WHERE b.user_id=u.id AND ($2='' OR b.kind=$2) AND ` + bindingState + ` IN ('stopped','off','failing')))
		AND ($3<>'none' OR NOT EXISTS(SELECT 1 FROM ` + adminBindings + ` b WHERE b.user_id=u.id))`
	var total int
	if err := s.S.DB.QueryRow(ctx, `SELECT count(*)`+members, q, kind, show).Scan(&total); err != nil {
		s.dbError(w, err)
		return
	}
	pages := max(1, (total+size-1)/size)
	page = min(page, pages)
	items, err := s.S.JSON(ctx, `SELECT jsonb_build_object('id',u.id,'username',u.username,'display_name',u.display_name,'status',u.status,'bindings',COALESCE((
		SELECT jsonb_agg(jsonb_build_object('id',b.id,'kind',b.kind,'via',b.via,'label',b.label,'hint',b.hint,'created_at',b.created_at,'last_success_at',b.last_success_at,
			'failures',b.failures,'last_error',b.last_error,'disabled_at',b.disabled_at,'stopped_at',b.stopped_at,
			'stopped_by',(SELECT a.display_name FROM users a WHERE a.id=b.stopped_by),'state',`+bindingState+`) ORDER BY b.kind,b.id)
		FROM `+adminBindings+` b WHERE b.user_id=u.id),'[]'))`+members+` ORDER BY u.id LIMIT $4 OFFSET $5`, q, kind, show, size, (page-1)*size)
	if err != nil {
		s.dbError(w, err)
		return
	}
	bot, ok, err := s.messenger().SiteBot(ctx, s.S)
	if err != nil {
		s.dbError(w, err)
		return
	}
	site := map[string]any{"available": ok}
	if ok {
		site["username"] = bot.Username
	}
	var linked int
	if err := s.S.DB.QueryRow(ctx, `SELECT count(DISTINCT user_id) FROM notify_channels WHERE kind='telegram' AND via='site'`).Scan(&linked); err != nil {
		s.dbError(w, err)
		return
	}
	site["members"] = linked
	write(w, 200, map[string]any{"methods": methods, "items": items, "total": total, "page": page, "total_pages": pages, "site_bot": site, "service": s.notifyService(ctx)})
}

var bindingNames = map[string]string{notify.KindBrowser: "瀏覽器推播", notify.KindTelegram: "Telegram", notify.KindDiscord: "Discord"}

// adminNotifyBinding stops one binding of a member, takes that back, or sends
// it alone a test message. Each is kept in the member's 異動紀錄.
func (s *Server) adminNotifyBinding(w http.ResponseWriter, r *http.Request) {
	ctx, kind, id, action := r.Context(), r.PathValue("kind"), notifyID(r), r.PathValue("action")
	name, table := bindingNames[kind], "notify_channels"
	if kind == notify.KindBrowser {
		table = "notify_subscriptions"
	}
	set := map[string]string{
		"stop":    `stopped_at=COALESCE(stopped_at,now()),stopped_by=COALESCE(stopped_by,$2)`,
		"restore": `stopped_at=NULL,stopped_by=NULL`,
		// As the member's own test: what stopped it by itself may be fixed.
		"test": `disabled_at=CASE WHEN stopped_at IS NULL THEN NULL ELSE disabled_at END,failures=CASE WHEN stopped_at IS NULL THEN 0 ELSE failures END`,
	}[action]
	if name == "" || set == "" {
		fail(w, 404, "找不到這個操作")
		return
	}
	where, args := ` WHERE id=$1`, []any{id}
	if action == "stop" {
		args = append(args, user(r).ID)
	}
	if kind != notify.KindBrowser {
		args = append(args, kind)
		where += fmt.Sprintf(` AND kind=$%d`, len(args))
	}
	tx, err := s.S.DB.Begin(ctx)
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	var member int64
	var label string
	var stopped bool
	err = tx.QueryRow(ctx, `UPDATE `+table+` SET `+set+where+` RETURNING user_id,label,stopped_at IS NOT NULL`, args...).Scan(&member, &label, &stopped)
	if errors.Is(err, pgx.ErrNoRows) {
		fail(w, 404, "找不到這個綁定，會員可能已經移除")
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	if action == "test" && stopped {
		fail(w, 409, "這個綁定已由管理員停用，請先恢復再送測試訊息")
		return
	}
	if label == "" {
		label = name
	}
	if _, err = tx.Exec(ctx, `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$2,$3,$4)`, user(r).ID, member, "notify_"+action, name+"「"+label+"」"); err != nil {
		s.dbError(w, err)
		return
	}
	if err = tx.Commit(ctx); err != nil {
		s.dbError(w, err)
		return
	}
	if action != "test" {
		write(w, 200, map[string]any{"ok": true, "stopped": stopped})
		return
	}
	now := time.Now().In(taipeiZone())
	d := notify.Delivery{UserID: member, RuleName: "管理員測試通知", Date: now.Format(time.DateOnly), DataAt: now, Title: "測試通知",
		Body: fmt.Sprintf("管理員測試「%s」收不收得到通知（%s）", label, now.Format("15:04:05")), Kinds: []string{kind}}
	if kind == notify.KindBrowser {
		d.OnlyBrowser = id
		sender, err := s.notifyPush(ctx)
		if err != nil {
			fail(w, 503, err.Error())
			return
		}
		d, err = notify.Deliver(ctx, s.S, sender, nil, d)
		if err != nil {
			s.dbError(w, err)
			return
		}
	} else {
		d.Only = id
		if d, err = notify.Deliver(ctx, s.S, nil, s.messenger(), d); err != nil {
			s.dbError(w, err)
			return
		}
	}
	s.notifyDeliveryJSONOut(ctx, w, 200, member, d.ID)
}

// adminRecords are what was sent to members in the last thirty days: the
// pushes and messages, and the mails of a Pine 腳本通知 and of 處置股推論. The
// text of a mail's error can name the address it was refused for.
const adminRecords = `(SELECT 'd'||d.id key,d.id,d.user_id,d.created_at at,d.title,d.body,d.rule_name,d.task,
		CASE WHEN d.task->>'kind'='backtest_batch' THEN 'backtest' WHEN d.task IS NOT NULL THEN d.task->>'kind'
			WHEN d.rule_id IS NULL AND d.rule_name IN ('測試通知','管理員測試通知') THEN 'test' ELSE 'rule' END source,
		COALESCE((SELECT array_agg(DISTINCT COALESCE(e->>'kind','browser')) FROM jsonb_array_elements(d.results) e),'{}') ways,
		CASE WHEN d.sent>0 AND d.failed>0 THEN 'partial' WHEN d.sent>0 THEN 'ok' WHEN d.failed>0 THEN 'failed' ELSE 'none' END outcome,
		d.sent,d.failed,jsonb_array_length(d.symbols) count,'' error
	FROM notify_deliveries d WHERE d.date>=(now() AT TIME ZONE 'Asia/Taipei')::date-30
	UNION ALL SELECT 'p'||p.id,p.id,p.user_id,COALESCE(p.mailed_at,p.completed_at,p.created_at),p.name,
		CASE WHEN p.state='failed' THEN '執行沒有完成' ELSE '計算 '||p.total||' 檔，符合 '||p.hits||' 檔' END,'',NULL,'pine_notify',ARRAY['mail'],
		CASE p.mail_state WHEN 'sent' THEN 'ok' WHEN 'failed' THEN 'failed' ELSE 'pending' END,(p.mail_state='sent')::int,(p.mail_state='failed')::int,p.hits,p.mail_error
	FROM pine_notify_runs p WHERE p.send_mail AND p.state IN ('completed','failed') AND p.mail_state<>'skipped' AND p.created_at>now()-interval '30 days'
	UNION ALL SELECT 's'||m.user_id||'-'||m.date,0,m.user_id,COALESCE(m.sent_at,m.created_at),'處置股推論 '||to_char(m.date,'YYYY-MM-DD'),
		cardinality(m.symbols)||' 檔','',NULL,'disposition',ARRAY['mail'],
		CASE WHEN m.sent_at IS NOT NULL THEN 'ok' WHEN COALESCE(m.error,'')<>'' THEN 'failed' ELSE 'pending' END,(m.sent_at IS NOT NULL)::int,
		(m.sent_at IS NULL AND COALESCE(m.error,'')<>'')::int,cardinality(m.symbols),COALESCE(m.error,'')
	FROM disposition_mail_log m WHERE NOT m.dry_run AND m.created_at>now()-interval '30 days'
	UNION ALL SELECT 'a'||q.id,0,q.user_id,q.updated_at,n.title,n.body,'',NULL,n.topic,ARRAY['mail'],
		CASE q.state WHEN 'sent' THEN 'ok' WHEN 'failed' THEN 'failed' WHEN 'cancelled' THEN 'failed' ELSE 'pending' END,(q.state='sent')::int,(q.state IN ('failed','cancelled'))::int,0,
		CASE q.error_code WHEN 'send_failed' THEN '寄信服務沒有接受' WHEN 'mail_not_configured' THEN '寄信服務還沒設定' WHEN 'account_changed' THEN '帳號或信箱已變更，沒有寄出' ELSE q.error_code END
	FROM account_mail_queue q JOIN ai_notices n ON n.id=q.notice_id WHERE q.created_at>now()-interval '30 days')`

func (s *Server) adminNotifyRecords(w http.ResponseWriter, r *http.Request) {
	ctx, query := r.Context(), r.URL.Query()
	page, size := boundedInt(query.Get("page"), 1, 1, 100000), boundedInt(query.Get("page_size"), 50, 1, 100)
	day := func(name string) (string, bool) {
		v := query.Get(name)
		if v == "" {
			return "", true
		}
		_, err := time.Parse(time.DateOnly, v)
		return v, err == nil
	}
	from, okFrom := day("from")
	to, okTo := day("to")
	if !okFrom || !okTo {
		fail(w, 400, "日期格式不正確")
		return
	}
	args := []any{boundedInt(query.Get("user"), 0, 0, 1<<31-1), query.Get("source"), query.Get("way"), query.Get("outcome"), from, to, strings.TrimSpace(query.Get("q"))}
	where := ` FROM ` + adminRecords + ` r JOIN users u ON u.id=r.user_id WHERE ($1=0 OR r.user_id=$1) AND ($2='' OR r.source=$2) AND ($3='' OR $3=ANY(r.ways))
		AND ($4='' OR r.outcome=$4) AND ($5='' OR r.at>=($5||' 00:00+08')::timestamptz) AND ($6='' OR r.at<($6||' 00:00+08')::timestamptz+interval '1 day')
		AND ($7='' OR r.title ILIKE '%'||$7||'%' OR r.body ILIKE '%'||$7||'%' OR r.rule_name ILIKE '%'||$7||'%')`
	var total int
	if err := s.S.DB.QueryRow(ctx, `SELECT count(*)`+where, args...).Scan(&total); err != nil {
		s.dbError(w, err)
		return
	}
	pages := max(1, (total+size-1)/size)
	page = min(page, pages)
	items, err := s.S.JSON(ctx, `SELECT jsonb_build_object('key',r.key,'id',r.id,'user_id',r.user_id,'member',u.display_name,'username',u.username,'at',r.at,'title',r.title,'body',r.body,
		'rule_name',r.rule_name,'task',r.task,'source',r.source,'ways',r.ways,'outcome',r.outcome,'sent',r.sent,'failed',r.failed,'count',r.count,
		'error',regexp_replace(r.error,'[^[:space:]<>"'':;,()]+@[^[:space:]<>"'':;,()]+','（信箱）','g'))`+where+` ORDER BY r.at DESC,r.key DESC LIMIT $8 OFFSET $9`,
		append(args, size, (page-1)*size)...)
	if err != nil {
		s.dbError(w, err)
		return
	}
	members, err := s.S.JSON(ctx, `SELECT jsonb_build_object('id',id,'display_name',display_name,'username',username) FROM users ORDER BY id LIMIT 1000`)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"items": items, "total": total, "page": page, "total_pages": pages, "members": members, "days": 30})
}

// adminNotifyRecord is one push with its stocks and how each device took it.
func (s *Server) adminNotifyRecord(w http.ResponseWriter, r *http.Request) {
	rows, err := s.S.JSON(r.Context(), `SELECT `+notifyDeliveryJSON+`||jsonb_build_object('symbols',d.symbols,'results',d.results,'member',u.display_name,'username',u.username)
		FROM notify_deliveries d JOIN users u ON u.id=d.user_id WHERE d.id=$1`, notifyID(r))
	if err != nil {
		s.dbError(w, err)
		return
	}
	if len(rows) == 0 {
		fail(w, 404, "找不到這則通知，可能已超過保存期限")
		return
	}
	write(w, 200, rows[0])
}
