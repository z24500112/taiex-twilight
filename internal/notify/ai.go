package notify

import (
	"context"
	"log"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/store"
)

// KindAI is 「AI 連線」: an AI was connected to a member's account, or cut off.
const KindAI = "ai"

// KindPasskey is 通行密鑰: one was added to a member's account, or removed.
const KindPasskey = "passkey"

// AINotices tells members what became of their AI connections (user,
// 2026-12-28; httpapi/ai_notice.go writes them) and of their passkeys
// (2027-01-02; httpapi/passkey.go), wherever they can be
// reached: it is about who gets into the account, so there is no switch. Each
// is told once, even if a push then fails; one that waited longer than a
// finished task would is left to the mail.
func AINotices(ctx context.Context, s *store.Store, deliver func(context.Context, Delivery) (Delivery, error)) error {
	rows, err := s.DB.Query(ctx, `UPDATE ai_notices SET told_at=now() WHERE id IN (SELECT id FROM ai_notices WHERE told_at IS NULL ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED)
		RETURNING id,user_id,COALESCE(connection_id,0),topic,event,title,body,created_at,created_at>now()-$1::interval`, taskWindow)
	if err != nil {
		return err
	}
	type notice struct {
		id, user, connection int64
		kind, event          string
		title, body          string
		at                   time.Time
		fresh                bool
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (notice, error) {
		var n notice
		return n, row.Scan(&n.id, &n.user, &n.connection, &n.kind, &n.event, &n.title, &n.body, &n.at, &n.fresh)
	})
	if err != nil {
		return err
	}
	for _, n := range list {
		if !n.fresh {
			continue
		}
		kinds, err := ReachableKinds(ctx, s, n.user)
		if err != nil {
			return err
		}
		d, err := deliver(ctx, Delivery{UserID: n.user, Title: n.title, Body: n.body, Kinds: kinds, DataAt: n.at,
			Date: n.at.In(time.FixedZone("Asia/Taipei", 8*3600)).Format(time.DateOnly), Task: &TaskRef{Kind: n.kind, Run: n.connection, Stage: n.event}})
		if err != nil {
			log.Printf("notify: account notice %d: %v", n.id, err)
			continue
		}
		if _, err = s.DB.Exec(ctx, `UPDATE ai_notices SET delivery_id=$2 WHERE id=$1`, n.id, d.ID); err != nil {
			return err
		}
	}
	return nil
}
