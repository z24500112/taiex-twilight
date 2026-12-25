package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"twstock/internal/notify"
	"twstock/internal/research"
	"twstock/internal/webpush"
)

// 通知設定: a member's rules, the browsers that take their pushes and what
// was pushed. The scans and pushes are the notify worker's
// (internal/notify); these routes keep what the member chose, register a
// browser and send a test push.

// MaxNotifyDevices is how many browsers one member may register.
const MaxNotifyDevices = 20

type notifyInput struct {
	Name       string                    `json:"name"`
	Enabled    bool                      `json:"enabled"`
	Definition research.ScreenDefinition `json:"definition"`
	Interval   int                       `json:"interval_minutes"`
	Start      string                    `json:"start_time"`
	End        string                    `json:"end_time"`
	Title      string                    `json:"title_template"`
	Body       string                    `json:"body_template"`
	// Channels are the kinds the rule sends to; a page from before Telegram
	// and Discord sends none, which is the browsers.
	Channels []string `json:"channels"`
}

func (in notifyInput) rule() notify.Rule {
	channels := in.Channels
	if channels == nil {
		channels = []string{notify.KindBrowser}
	}
	if kinds, err := notify.NormalizeKinds(channels); err == nil {
		channels = kinds
	}
	return notify.Rule{Name: strings.TrimSpace(in.Name), Enabled: in.Enabled, Definition: in.Definition, Interval: in.Interval,
		Start: in.Start, End: in.End, Title: strings.TrimSpace(in.Title), Body: strings.TrimSpace(in.Body), Channels: channels}
}

const notifyRuleJSON = `jsonb_build_object('id',r.id,'name',r.name,'enabled',r.enabled,'definition',r.definition,'interval_minutes',r.interval_minutes,
	'start_time',r.start_time,'end_time',r.end_time,'title_template',r.title_template,'body_template',r.body_template,'channels',r.channels,
	'last_scan_at',r.last_scan_at,'last_data_at',r.last_data_at,'last_scan_ms',r.last_scan_ms,'last_scan_total',r.last_scan_total,
	'last_scan_matched',r.last_scan_matched,'last_scan_note',r.last_scan_note,
	'today_hits',(SELECT count(*) FROM notify_hits h WHERE h.rule_id=r.id AND h.date=(now() AT TIME ZONE 'Asia/Taipei')::date),
	'created_at',r.created_at,'updated_at',r.updated_at)`

const notifyDeliveryJSON = `jsonb_build_object('id',d.id,'rule_id',d.rule_id,'rule_name',d.rule_name,'date',d.date,'data_at',d.data_at,
	'title',d.title,'body',d.body,'count',jsonb_array_length(d.symbols),'sent',d.sent,'failed',d.failed,'created_at',d.created_at,
	'read_at',d.read_at,'task',d.task)`

func notifyID(r *http.Request) int64 {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	return id
}

// notifyService tells the page whether the scanning worker is up.
func (s *Server) notifyService(ctx context.Context) map[string]any {
	var alive bool
	if err := s.S.DB.QueryRow(ctx, `SELECT updated_at>now()-interval '2 minutes' FROM settings WHERE key='notify-worker'`).Scan(&alive); err != nil {
		alive = false
	}
	return map[string]any{"alive": alive}
}

// notifyPush is the push sender of the api, made once from the stored keys.
func (s *Server) notifyPush(ctx context.Context) (*webpush.Sender, error) {
	s.notifyMu.Lock()
	defer s.notifyMu.Unlock()
	if s.notifySender != nil {
		return s.notifySender, nil
	}
	sender, err := notify.NewSender(ctx, s.S, s.Vault, s.PublicOrigin)
	if err != nil {
		return nil, err
	}
	s.notifySender = sender
	return sender, nil
}

func (s *Server) notifyRules(w http.ResponseWriter, r *http.Request) {
	items, err := s.S.JSON(r.Context(), `SELECT `+notifyRuleJSON+` FROM notify_rules r WHERE r.user_id=$1 ORDER BY r.id`, user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"items": items, "service": s.notifyService(r.Context()),
		"limits":    map[string]int{"rules": notify.MaxRules, "enabled": notify.MaxEnabled, "devices": MaxNotifyDevices},
		"defaults":  map[string]any{"title_template": notify.DefaultTitle, "body_template": notify.DefaultBody, "start_time": "09:00", "end_time": "13:30", "interval_minutes": 5},
		"intervals": notify.Intervals, "placeholders": notify.Placeholders, "algorithm": research.LiveDailyAlgorithm})
}

func (s *Server) notifyRuleJSON(ctx context.Context, w http.ResponseWriter, status int, uid, id int64) {
	rows, err := s.S.JSON(ctx, `SELECT `+notifyRuleJSON+` FROM notify_rules r WHERE r.id=$1 AND r.user_id=$2`, id, uid)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if len(rows) == 0 {
		fail(w, 404, "找不到這條通知規則")
		return
	}
	write(w, status, rows[0])
}

func (s *Server) notifyRuleSave(w http.ResponseWriter, r *http.Request) {
	var in notifyInput
	if !decode(w, r, &in) {
		return
	}
	rule := in.rule()
	if err := rule.Validate(); err != nil {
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
	// A member's rules are counted under a lock, so two requests cannot both take the last place.
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(7712370, $1::int)`, int32(u.ID)); err != nil {
		s.dbError(w, err)
		return
	}
	if !s.validateScreenGroups(w, r, tx, &rule.Definition) {
		return
	}
	id := notifyID(r)
	if r.Method == http.MethodPut {
		var exists bool
		if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM notify_rules WHERE id=$1 AND user_id=$2)`, id, u.ID).Scan(&exists); err != nil {
			s.dbError(w, err)
			return
		}
		if !exists {
			fail(w, 404, "找不到這條通知規則")
			return
		}
	} else {
		var count int
		if err = tx.QueryRow(ctx, `SELECT count(*) FROM notify_rules WHERE user_id=$1`, u.ID).Scan(&count); err != nil {
			s.dbError(w, err)
			return
		}
		if count >= notify.MaxRules {
			fail(w, 409, fmt.Sprintf("每位會員最多保存 %d 條通知規則", notify.MaxRules))
			return
		}
	}
	if rule.Enabled {
		var enabled int
		if err = tx.QueryRow(ctx, `SELECT count(*) FROM notify_rules WHERE user_id=$1 AND enabled AND id<>$2`, u.ID, id).Scan(&enabled); err != nil {
			s.dbError(w, err)
			return
		}
		if enabled >= notify.MaxEnabled {
			fail(w, 409, fmt.Sprintf("最多同時啟用 %d 條規則：每條規則每次都要掃描整個範圍", notify.MaxEnabled))
			return
		}
	}
	status := 200
	if r.Method == http.MethodPut {
		_, err = tx.Exec(ctx, `UPDATE notify_rules SET name=$3,enabled=$4,definition=$5,interval_minutes=$6,start_time=$7,end_time=$8,title_template=$9,body_template=$10,
			channels=$11,last_scan_note=CASE WHEN $4 THEN last_scan_note ELSE '' END,updated_at=now() WHERE id=$1 AND user_id=$2`,
			id, u.ID, rule.Name, rule.Enabled, rule.Definition, rule.Interval, rule.Start, rule.End, rule.Title, rule.Body, kindsJSON(rule.Channels))
	} else {
		status = 201
		err = tx.QueryRow(ctx, `INSERT INTO notify_rules(user_id,name,enabled,definition,interval_minutes,start_time,end_time,title_template,body_template,channels)
			VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, u.ID, rule.Name, rule.Enabled, rule.Definition, rule.Interval, rule.Start, rule.End, rule.Title, rule.Body,
			kindsJSON(rule.Channels)).Scan(&id)
	}
	if err == nil {
		err = tx.Commit(ctx)
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	s.notifyRuleJSON(ctx, w, status, u.ID, id)
}

func (s *Server) notifyRuleDelete(w http.ResponseWriter, r *http.Request) {
	tag, err := s.S.DB.Exec(r.Context(), `DELETE FROM notify_rules WHERE id=$1 AND user_id=$2`, notifyID(r), user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if tag.RowsAffected() == 0 {
		fail(w, 404, "找不到這條通知規則")
		return
	}
	write(w, 200, map[string]bool{"ok": true})
}

// notifyUniverse counts a rule's stocks on the latest trading day.
func (s *Server) notifyUniverse(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Definition research.ScreenDefinition `json:"definition"`
	}
	if !decode(w, r, &in) {
		return
	}
	d := in.Definition
	// Only the scope is counted: any valid condition stands in for the rule's.
	d.Condition, d.Sort, d.Pine = research.DefaultScreen().Condition, research.DefaultScreen().Sort, nil
	if err := d.Validate(); err != nil {
		fail(w, 400, err.Error())
		return
	}
	date, err := research.ScreenDate(r.Context(), s.S, "")
	if err != nil {
		fail(w, 409, err.Error())
		return
	}
	stocks, err := research.ScreenUniverse(r.Context(), s.S.DB, d, date, user(r).ID, nil)
	if err != nil {
		s.dbError(w, err)
		return
	}
	total := 0
	for _, stock := range stocks {
		if stock.Market != "unknown" {
			total++
		}
	}
	write(w, 200, map[string]any{"date": date, "total": total})
}

func (s *Server) notifyKey(w http.ResponseWriter, r *http.Request) {
	sender, err := s.notifyPush(r.Context())
	if err != nil {
		fail(w, 503, err.Error())
		return
	}
	write(w, 200, map[string]string{"public_key": sender.Keys.Public()})
}

func (s *Server) notifySubscriptions(w http.ResponseWriter, r *http.Request) {
	items, err := s.S.JSON(r.Context(), `SELECT jsonb_build_object('id',id,'endpoint',endpoint,'label',label,'created_at',created_at,'updated_at',updated_at,
		'last_success_at',last_success_at,'failures',failures,'last_error',last_error,'disabled_at',COALESCE(stopped_at,disabled_at),'stopped',stopped_at IS NOT NULL) FROM notify_subscriptions WHERE user_id=$1 ORDER BY id`, user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"items": items})
}

// notifySubscribe registers this browser for the member; the same browser
// again (its endpoint) is updated and switched back on.
func (s *Server) notifySubscribe(w http.ResponseWriter, r *http.Request) {
	var in struct {
		webpush.Subscription
		Label string `json:"label"`
	}
	if !decode(w, r, &in) {
		return
	}
	if err := in.Subscription.Validate(); err != nil {
		fail(w, 400, err.Error())
		return
	}
	in.Label = strings.TrimSpace(in.Label)
	if utf8.RuneCountInString(in.Label) > 120 {
		in.Label = string([]rune(in.Label)[:120])
	}
	ctx, u := r.Context(), user(r)
	tx, err := s.S.DB.Begin(ctx)
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(7712370, $1::int)`, int32(u.ID)); err != nil {
		s.dbError(w, err)
		return
	}
	var count int
	if err = tx.QueryRow(ctx, `SELECT count(*) FROM notify_subscriptions WHERE user_id=$1 AND endpoint<>$2`, u.ID, in.Endpoint).Scan(&count); err != nil {
		s.dbError(w, err)
		return
	}
	if count >= MaxNotifyDevices {
		fail(w, 409, fmt.Sprintf("每位會員最多登記 %d 個瀏覽器，請先移除不用的", MaxNotifyDevices))
		return
	}
	var id int64
	var stopped bool
	// A browser another member registered before now belongs to whoever signed in on it last.
	// One an administrator stopped stays stopped while it is the same member's.
	if err = tx.QueryRow(ctx, `INSERT INTO notify_subscriptions(user_id,endpoint,p256dh,auth,label) VALUES($1,$2,$3,$4,$5)
		ON CONFLICT (endpoint) DO UPDATE SET user_id=excluded.user_id,p256dh=excluded.p256dh,auth=excluded.auth,label=excluded.label,
		updated_at=now(),failures=0,last_error='',disabled_at=NULL,
		stopped_at=CASE WHEN notify_subscriptions.user_id=excluded.user_id THEN notify_subscriptions.stopped_at END,
		stopped_by=CASE WHEN notify_subscriptions.user_id=excluded.user_id THEN notify_subscriptions.stopped_by END
		RETURNING id,stopped_at IS NOT NULL`, u.ID, in.Endpoint, in.P256dh, in.Auth, in.Label).Scan(&id, &stopped); err != nil {
		s.dbError(w, err)
		return
	}
	if err = tx.Commit(ctx); err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 201, map[string]any{"id": id, "stopped": stopped})
}

func (s *Server) notifyUnsubscribe(w http.ResponseWriter, r *http.Request) {
	tag, err := s.S.DB.Exec(r.Context(), `DELETE FROM notify_subscriptions WHERE id=$1 AND user_id=$2`, notifyID(r), user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if tag.RowsAffected() == 0 {
		fail(w, 404, "找不到這個瀏覽器")
		return
	}
	write(w, 200, map[string]bool{"ok": true})
}

// notifyTest pushes a test notification to every browser of the member.
func (s *Server) notifyTest(w http.ResponseWriter, r *http.Request) {
	ctx, u := r.Context(), user(r)
	var devices int
	if err := s.S.DB.QueryRow(ctx, `SELECT count(*) FROM notify_subscriptions WHERE user_id=$1 AND disabled_at IS NULL AND stopped_at IS NULL`, u.ID).Scan(&devices); err != nil {
		s.dbError(w, err)
		return
	}
	if devices == 0 {
		fail(w, 409, "還沒有啟用通知的瀏覽器，請先按「在這個瀏覽器啟用通知」")
		return
	}
	sender, err := s.notifyPush(ctx)
	if err != nil {
		fail(w, 503, err.Error())
		return
	}
	now := time.Now().In(taipeiZone())
	d, err := notify.Deliver(ctx, s.S, sender, nil, notify.Delivery{UserID: u.ID, RuleName: "測試通知", Date: now.Format(time.DateOnly), DataAt: now,
		Title: "測試通知", Body: "通知設定已可推播到這個瀏覽器（" + now.Format("15:04:05") + "）"})
	if err != nil {
		s.dbError(w, err)
		return
	}
	s.notifyDeliveryJSONOut(ctx, w, 200, u.ID, d.ID)
}

// notifyTasks are the member's choices of 任務通知, by the kind of task.
func (s *Server) notifyTasks(w http.ResponseWriter, r *http.Request) {
	t, err := notify.LoadTaskChoices(r.Context(), s.S, user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"tasks": t})
}

// notifyTaskSave keeps one kind's choice.
func (s *Server) notifyTaskSave(w http.ResponseWriter, r *http.Request) {
	kind := r.PathValue("kind")
	if !slices.Contains(notify.TaskKinds, kind) {
		fail(w, 404, "不支援的任務類型")
		return
	}
	var in notify.TaskChoice
	if !decode(w, r, &in) {
		return
	}
	t, err := in.Normalize()
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	if err = notify.SaveTaskChoice(r.Context(), s.S, user(r).ID, kind, t); err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, t)
}

func taipeiZone() *time.Location {
	loc, err := time.LoadLocation("Asia/Taipei")
	if err != nil {
		return time.FixedZone("Asia/Taipei", 8*3600)
	}
	return loc
}

// notifyDeliveries lists the member's latest pushes; ?summary=1 only counts
// today's, for the menu's badge.
// notifyDeliveries is 通知歷史: the latest pushes, how many came today and how
// many the member has not read (the top bar's count, user 2026-12-21).
func (s *Server) notifyDeliveries(w http.ResponseWriter, r *http.Request) {
	var today, unread int
	if err := s.S.DB.QueryRow(r.Context(), `SELECT count(*) FILTER (WHERE (rule_id IS NOT NULL OR task IS NOT NULL) AND date=(now() AT TIME ZONE 'Asia/Taipei')::date),
		count(*) FILTER (WHERE read_at IS NULL) FROM notify_deliveries WHERE user_id=$1`, user(r).ID).Scan(&today, &unread); err != nil {
		s.dbError(w, err)
		return
	}
	if r.URL.Query().Get("summary") == "1" {
		write(w, 200, map[string]any{"today": today, "unread": unread})
		return
	}
	items, err := s.S.JSON(r.Context(), `SELECT `+notifyDeliveryJSON+` FROM notify_deliveries d WHERE d.user_id=$1 ORDER BY d.id DESC LIMIT 100`, user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"items": items, "today": today, "unread": unread})
}

// notifyDeliveriesRead marks pushes read: the ones named, or all of them.
func (s *Server) notifyDeliveriesRead(w http.ResponseWriter, r *http.Request) {
	var in struct {
		IDs []int64 `json:"ids"`
		All bool    `json:"all"`
	}
	if !decode(w, r, &in) {
		return
	}
	if !in.All && len(in.IDs) == 0 {
		fail(w, 400, "請選擇要標為已讀的通知")
		return
	}
	if in.IDs == nil {
		in.IDs = []int64{}
	}
	var unread int
	if err := s.S.DB.QueryRow(r.Context(), `WITH marked AS (UPDATE notify_deliveries SET read_at=now()
		WHERE user_id=$1 AND read_at IS NULL AND ($2 OR id=ANY($3)) RETURNING id)
		SELECT count(*) FROM notify_deliveries WHERE user_id=$1 AND read_at IS NULL AND id NOT IN (SELECT id FROM marked)`,
		user(r).ID, in.All, in.IDs).Scan(&unread); err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"unread": unread})
}

func (s *Server) notifyDeliveryJSONOut(ctx context.Context, w http.ResponseWriter, status int, uid, id int64) {
	rows, err := s.S.JSON(ctx, `SELECT `+notifyDeliveryJSON+`||jsonb_build_object('symbols',d.symbols,'results',d.results) FROM notify_deliveries d WHERE d.id=$1 AND d.user_id=$2`, id, uid)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if len(rows) == 0 {
		fail(w, 404, "找不到這則通知")
		return
	}
	write(w, status, rows[0])
}

func (s *Server) notifyDelivery(w http.ResponseWriter, r *http.Request) {
	s.notifyDeliveryJSONOut(r.Context(), w, 200, user(r).ID, notifyID(r))
}
