package httpapi

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/aiauth"
	"twstock/internal/store"
)

// A member is told when an AI is connected to the account and when one is cut
// off (user, 2026-12-28), whoever did it: by mail, and wherever 通知設定
// reaches the member. What is told is written together with the change, so
// neither is there without the other; RunAccountMail sends the mail and the
// notification service the rest (notify.AINotices).

const (
	aiConnected = "connected"
	aiRemoved   = "removed"
)

// aiReasons are the reasons a connection's page gives, as said to the member.
var aiReasons = map[string]string{"會員自行中斷": "你在網站的「AI 連線」中斷"}

// aiNotice writes what a member is told of one of the connections. replaced
// is how many older ones a new one took the place of.
func aiNotice(ctx context.Context, tx pgx.Tx, id int64, event, reason string, replaced int64) error {
	var member, version int64
	var kind, software, name string
	var scopes []string
	var expires *time.Time
	var mail bool
	if err := tx.QueryRow(ctx, `SELECT u.id,u.auth_version,c.kind,c.software,c.name,c.scopes,c.expires_at,u.email_verified_at IS NOT NULL AND COALESCE(u.email,'')<>''
		FROM ai_connections c JOIN users u ON u.id=c.user_id WHERE c.id=$1`, id).Scan(&member, &version, &kind, &software, &name, &scopes, &expires, &mail); err != nil {
		return err
	}
	title, body := aiNoticeText(event, kind, software, name, scopes, expires, reason, replaced, store.TaipeiNow())
	return accountTell(ctx, tx, "ai", member, version, &id, event, title, body, mail)
}

// aiAccountChanged tells a member which AIs a change to the account has just
// cut off: they go by the version of the account, as a sign-in does, so every
// one that worked until then has to be connected again. They are told of
// together. It is called after the version was raised. Somebody suspended is
// not told: they are shut out of the site itself.
func aiAccountChanged(ctx context.Context, tx pgx.Tx, member int64, reason string) error {
	var version int64
	var mail bool
	var names []string
	if err := tx.QueryRow(ctx, `SELECT u.auth_version,u.email_verified_at IS NOT NULL AND COALESCE(u.email,'')<>'',
		ARRAY(SELECT c.name FROM ai_connections c WHERE c.user_id=u.id AND u.status='active' AND c.auth_version=u.auth_version-1 AND c.revoked_at IS NULL
			AND CASE WHEN c.kind='key' THEN c.expires_at IS NULL OR c.expires_at>now()
				ELSE EXISTS(SELECT 1 FROM ai_tokens t WHERE t.connection_id=c.id AND t.kind='refresh' AND t.replaced_at IS NULL AND t.expires_at>now()) END
			ORDER BY c.id)
		FROM users u WHERE u.id=$1`, member).Scan(&version, &mail, &names); err != nil || len(names) == 0 {
		return err
	}
	title, body := aiChangedText(names, reason, store.TaipeiNow())
	return accountTell(ctx, tx, "ai", member, version, nil, aiRemoved, title, body, mail)
}

// accountTell puts down what a member is told of who gets into the account:
// topic is "ai" or "passkey" (passkey.go). connection is nil when it is about
// more than one AI, or none.
func accountTell(ctx context.Context, tx pgx.Tx, topic string, member, version int64, connection *int64, event, title, body string, mail bool) error {
	var notice int64
	if err := tx.QueryRow(ctx, `INSERT INTO ai_notices(user_id,connection_id,event,title,body,topic) VALUES($1,$2,$3,$4,$5,$6) RETURNING id`, member, connection, event, title, body, topic).Scan(&notice); err != nil {
		return err
	}
	if !mail {
		return nil
	}
	_, err := tx.Exec(ctx, `INSERT INTO account_mail_queue(user_id,auth_version,kind,notice_id) VALUES($1,$2,'ai_notice',$3)`, member, version, notice)
	return err
}

const (
	aiStamp = "2006/01/02 15:04"
	// aiTryFirst: a member who has just connected one may not know what for (user, 2026-12-29).
	aiTryFirst = "可以先跟它說：「幫我優化最近一次回測的策略」、「幫我優化選股範本的條件」或「今天盤後重點」。更多範例在網站的「AI 連線」。"
	aiCutAfter = "要再使用，請到網站的「AI 連線」重新接上。如果不是你本人操作，請更改密碼。"
)

func aiChangedText(names []string, reason string, now time.Time) (title, body string) {
	title = names[0] + " 已中斷，不能再使用你的暮盤帳號"
	lines := []string{}
	if len(names) > 1 {
		title = fmt.Sprintf("%d 個 AI 已中斷，不能再使用你的暮盤帳號", len(names))
		lines = append(lines, "中斷的 AI："+strings.Join(names, "、"))
	}
	return title, strings.Join(append(lines, "原因："+reason+"，AI 需要重新連線", "時間："+now.Format(aiStamp), "", aiCutAfter), "\n")
}

func aiNoticeText(event, kind, software, name string, scopes []string, expires *time.Time, reason string, replaced int64, now time.Time) (title, body string) {
	who := aiauth.Names[software]
	if who == "" {
		who = aiauth.Names[aiauth.Other]
	}
	lines := []string{}
	add := func(label, value string) { lines = append(lines, label+"："+value) }
	if name != "" && name != who {
		add("連線名稱", name)
	}
	if event == aiConnected {
		title = who + " 已接上你的暮盤帳號"
		way := "登入同意"
		if kind == "key" {
			way = "連線金鑰"
			if expires != nil {
				way += "，有效到 " + expires.In(now.Location()).Format("2006/01/02")
			}
		}
		add("連線方式", way)
		add("權限", strings.Join(aiauth.Labels(scopes), "、"))
		add("時間", now.Format(aiStamp))
		if replaced > 0 {
			lines = append(lines, fmt.Sprintf("原本的 %d 個連線已由這個取代。", replaced))
		}
		return title, strings.Join(append(lines, "", aiTryFirst, "", "如果不是你本人操作，請立刻到網站的「AI 連線」中斷它，並更改密碼。"), "\n")
	}
	title = who + " 已中斷，不能再使用你的暮盤帳號"
	if said := aiReasons[reason]; said != "" {
		reason = said
	}
	add("原因", reason)
	add("時間", now.Format(aiStamp))
	return title, strings.Join(append(lines, "", aiCutAfter), "\n")
}
