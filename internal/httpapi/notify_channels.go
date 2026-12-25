package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"twstock/internal/notify"
)

// 通知設定's Telegram and Discord (user, 2026-12-19): a member's chats and
// webhooks, linking a chat through the site's bot or adding one of the
// member's own bot, a test message to each, and the site's bot, which an
// administrator sets. Bot tokens and webhook addresses never leave the server.

func kindsJSON(kinds []string) string {
	raw, _ := json.Marshal(kinds)
	return string(raw)
}

func (s *Server) messenger() *notify.Messenger {
	if s.NotifyMessenger != nil {
		return s.NotifyMessenger
	}
	return &notify.Messenger{Vault: s.Vault, Origin: s.PublicOrigin}
}

const notifyChannelJSON = `jsonb_build_object('id',c.id,'kind',c.kind,'via',c.via,'label',c.label,'hint',c.hint,'created_at',c.created_at,
	'last_success_at',c.last_success_at,'failures',c.failures,'last_error',c.last_error,'disabled_at',COALESCE(c.stopped_at,c.disabled_at),'stopped',c.stopped_at IS NOT NULL)`

// channelFail answers a failed add or test: what Telegram, Discord or the
// member's input got wrong as 400, a channel already there as 409.
func (s *Server) channelFail(w http.ResponseWriter, err error) {
	var pgErr *pgconn.PgError
	switch {
	case errors.Is(err, notify.ErrDuplicate):
		fail(w, 409, err.Error())
	case errors.As(err, &pgErr) || errors.Is(err, pgx.ErrNoRows) || errors.Is(err, context.Canceled):
		s.dbError(w, err)
	default:
		fail(w, 400, err.Error())
	}
}

func (s *Server) notifyChannels(w http.ResponseWriter, r *http.Request) {
	ctx, u := r.Context(), user(r)
	items, err := s.S.JSON(ctx, `SELECT `+notifyChannelJSON+` FROM notify_channels c WHERE c.user_id=$1 ORDER BY c.id`, u.ID)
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
	write(w, 200, map[string]any{"items": items, "limit": notify.MaxChannels, "site_bot": site, "link_minutes": notify.LinkMinutes, "list_max": notify.ListMax})
}

func (s *Server) notifyChannelOut(ctx context.Context, w http.ResponseWriter, status int, uid, id int64) {
	rows, err := s.S.JSON(ctx, `SELECT `+notifyChannelJSON+` FROM notify_channels c WHERE c.id=$1 AND c.user_id=$2`, id, uid)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if len(rows) == 0 {
		fail(w, 404, "找不到這個通知管道")
		return
	}
	write(w, status, rows[0])
}

func (s *Server) notifyDiscordAdd(w http.ResponseWriter, r *http.Request) {
	var in struct {
		URL   string `json:"url"`
		Label string `json:"label"`
	}
	if !decode(w, r, &in) {
		return
	}
	ctx, u := r.Context(), user(r)
	id, err := s.messenger().AddDiscord(ctx, s.S, u.ID, in.URL, in.Label)
	if err != nil {
		s.channelFail(w, err)
		return
	}
	s.notifyChannelOut(ctx, w, 201, u.ID, id)
}

func (s *Server) notifyTelegramAdd(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Token string `json:"token"`
		Chat  string `json:"chat_id"`
		Label string `json:"label"`
	}
	if !decode(w, r, &in) {
		return
	}
	ctx, u := r.Context(), user(r)
	id, err := s.messenger().AddTelegram(ctx, s.S, u.ID, strings.TrimSpace(in.Token), in.Chat, in.Label)
	if err != nil {
		s.channelFail(w, err)
		return
	}
	s.notifyChannelOut(ctx, w, 201, u.ID, id)
}

// notifyTelegramChats lists the chats the member's own bot has heard from.
func (s *Server) notifyTelegramChats(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Token string `json:"token"`
	}
	if !decode(w, r, &in) {
		return
	}
	bot, chats, err := s.messenger().RecentChats(r.Context(), strings.TrimSpace(in.Token))
	if err != nil {
		s.channelFail(w, err)
		return
	}
	write(w, 200, map[string]any{"bot": map[string]string{"username": bot.Username}, "chats": chats})
}

// notifyTelegramLink makes a code that opens the site's bot for this member.
func (s *Server) notifyTelegramLink(w http.ResponseWriter, r *http.Request) {
	ctx, u := r.Context(), user(r)
	bot, ok, err := s.messenger().SiteBot(ctx, s.S)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if !ok {
		fail(w, 409, "網站的 Telegram 機器人尚未設定：請管理員先設定，或改用自己的機器人")
		return
	}
	code, expires, err := notify.NewLink(ctx, s.S, u.ID)
	if err != nil {
		s.channelFail(w, err)
		return
	}
	write(w, 201, map[string]any{"code": code, "url": "https://t.me/" + bot.Username + "?start=" + code, "bot": bot.Username, "expires_at": expires})
}

// notifyTelegramLinkState reads the site bot's messages and says whether the
// member's code linked a chat yet.
func (s *Server) notifyTelegramLinkState(w http.ResponseWriter, r *http.Request) {
	ctx, u := r.Context(), user(r)
	problem := ""
	if err := s.messenger().ProcessUpdates(ctx, s.S); err != nil {
		problem = err.Error()
	}
	var channel *int64
	var expires time.Time
	err := s.S.DB.QueryRow(ctx, `SELECT channel_id,expires_at FROM notify_telegram_links WHERE code=$1 AND user_id=$2`, r.PathValue("code"), u.ID).Scan(&channel, &expires)
	if errors.Is(err, pgx.ErrNoRows) {
		fail(w, 404, "找不到這個連結碼")
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	switch {
	case channel != nil:
		rows, err := s.S.JSON(ctx, `SELECT `+notifyChannelJSON+` FROM notify_channels c WHERE c.id=$1 AND c.user_id=$2`, *channel, u.ID)
		if err != nil || len(rows) == 0 {
			s.dbError(w, errors.Join(err, pgx.ErrNoRows))
			return
		}
		write(w, 200, map[string]any{"state": "linked", "channel": rows[0]})
	case time.Now().After(expires):
		write(w, 200, map[string]any{"state": "expired"})
	default:
		write(w, 200, map[string]any{"state": "pending", "problem": problem})
	}
}

func (s *Server) notifyChannelDelete(w http.ResponseWriter, r *http.Request) {
	tag, err := s.S.DB.Exec(r.Context(), `DELETE FROM notify_channels WHERE id=$1 AND user_id=$2`, notifyID(r), user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if tag.RowsAffected() == 0 {
		fail(w, 404, "找不到這個通知管道")
		return
	}
	write(w, 200, map[string]bool{"ok": true})
}

// notifyChannelTest sends one test message to one channel, taking a disabled
// one back first: the member may have fixed what stopped it.
func (s *Server) notifyChannelTest(w http.ResponseWriter, r *http.Request) {
	ctx, u := r.Context(), user(r)
	id := notifyID(r)
	var kind, label string
	var stopped bool
	err := s.S.DB.QueryRow(ctx, `UPDATE notify_channels SET disabled_at=CASE WHEN stopped_at IS NULL THEN NULL ELSE disabled_at END,
		failures=CASE WHEN stopped_at IS NULL THEN 0 ELSE failures END WHERE id=$1 AND user_id=$2 RETURNING kind,label,stopped_at IS NOT NULL`, id, u.ID).Scan(&kind, &label, &stopped)
	if errors.Is(err, pgx.ErrNoRows) {
		fail(w, 404, "找不到這個通知管道")
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	if stopped {
		fail(w, 409, "管理員已停用這個通知管道，要恢復請聯絡管理員")
		return
	}
	now := time.Now().In(taipeiZone())
	d, err := notify.Deliver(ctx, s.S, nil, s.messenger(), notify.Delivery{UserID: u.ID, RuleName: "測試通知", Date: now.Format(time.DateOnly), DataAt: now,
		Title: "測試通知", Body: fmt.Sprintf("通知設定已可傳到「%s」（%s）", label, now.Format("15:04:05")), Kinds: []string{kind}, Only: id})
	if err != nil {
		s.dbError(w, err)
		return
	}
	s.notifyDeliveryJSONOut(ctx, w, 200, u.ID, d.ID)
}

// notifyTelegramBotSet keeps the site's bot, checked with Telegram first.
func (s *Server) notifyTelegramBotSet(w http.ResponseWriter, r *http.Request) {
	if !user(r).admin() {
		fail(w, 403, "只有管理員可以設定網站的 Telegram 機器人")
		return
	}
	var in struct {
		Token string `json:"token"`
	}
	if !decode(w, r, &in) {
		return
	}
	bot, err := s.messenger().SetSiteBot(r.Context(), s.S, strings.TrimSpace(in.Token))
	if err != nil {
		s.channelFail(w, err)
		return
	}
	write(w, 200, map[string]any{"available": true, "username": bot.Username})
}

func (s *Server) notifyTelegramBotDelete(w http.ResponseWriter, r *http.Request) {
	if !user(r).admin() {
		fail(w, 403, "只有管理員可以設定網站的 Telegram 機器人")
		return
	}
	if err := notify.DeleteSiteBot(r.Context(), s.S); err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"available": false})
}
