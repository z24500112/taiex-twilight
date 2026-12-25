package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/research"
	"twstock/internal/store"
)

// 個股提醒 (策略優化模組; user, 2026-12-24): the member's held stocks and
// when to look at them. The notify service judges them each evening.

const maxReminders = 200

func (s *Server) positionReminders(w http.ResponseWriter, r *http.Request) {
	ctx, uid := r.Context(), user(r).ID
	var unseen int
	if err := s.S.DB.QueryRow(ctx, `SELECT count(*) FROM position_reminder_hits h JOIN position_reminders r ON r.id=h.reminder_id WHERE r.user_id=$1 AND h.seen_at IS NULL`, uid).Scan(&unseen); err != nil {
		s.dbError(w, err)
		return
	}
	// The menu's count alone.
	if r.URL.Query().Get("count") != "" {
		write(w, 200, map[string]any{"unseen": unseen})
		return
	}
	items, err := s.S.JSON(ctx, `SELECT jsonb_build_object('id',r.id,'symbol',r.symbol,'name',i.name,'entry_date',r.entry_date,'entry_price',r.entry_price,'run_id',r.run_id,'from_backtest',r.as_of IS NOT NULL,'as_of',r.as_of,
		'run_name',(SELECT s.name||COALESCE('：'||NULLIF(v.definition->'combo'->>'name',''),' 第 '||v.version||' 版') FROM backtests b JOIN strategy_versions v ON v.id=b.version_id JOIN strategies s ON s.id=v.strategy_id WHERE b.id=r.run_id),
		'note',r.note,'rule',r.rule,'enabled',r.enabled,'last',r.last,'checked_through',r.checked_through,'created_at',r.created_at,
		'hit',(SELECT jsonb_build_object('id',h.id,'date',h.date,'day',h.day,'seen_at',h.seen_at) FROM position_reminder_hits h WHERE h.reminder_id=r.id AND h.version=r.version))
		FROM position_reminders r LEFT JOIN instruments i ON i.symbol=r.symbol WHERE r.user_id=$1 ORDER BY r.id DESC`, uid)
	if err != nil {
		s.dbError(w, err)
		return
	}
	hits, err := s.S.JSON(ctx, `SELECT jsonb_build_object('id',h.id,'reminder_id',r.id,'symbol',r.symbol,'name',i.name,'date',h.date,'rule',h.rule,'day',h.day,'note',r.note,'run_id',r.run_id,'entry_date',r.entry_date,'seen_at',h.seen_at,'created_at',h.created_at)
		FROM position_reminder_hits h JOIN position_reminders r ON r.id=h.reminder_id LEFT JOIN instruments i ON i.symbol=r.symbol WHERE r.user_id=$1 ORDER BY h.id DESC LIMIT 200`, uid)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"items": items, "hits": hits, "unseen": unseen, "limit": maxReminders})
}

// savePositionReminder adds a reminder, of a stock the member entered or of
// one a backtest they read still held at its end, or changes one. What it
// watches for, once changed, is watched afresh.
func (s *Server) savePositionReminder(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Symbol     string                `json:"symbol"`
		EntryDate  string                `json:"entry_date"`
		EntryPrice float64               `json:"entry_price"`
		RunID      int64                 `json:"run_id"`
		Note       string                `json:"note"`
		Rule       research.ReminderRule `json:"rule"`
		Enabled    *bool                 `json:"enabled"`
	}
	if !decode(w, r, &b) {
		return
	}
	ctx, uid, id := r.Context(), user(r).ID, pathID(r)
	b.Note, b.Symbol = strings.TrimSpace(b.Note), strings.TrimSpace(b.Symbol)
	if len([]rune(b.Note)) > 200 {
		fail(w, 400, "備註最多 200 字")
		return
	}
	if b.Rule.Condition == nil || b.Rule.Days == 0 {
		b.Rule.Op = ""
	}
	if err := b.Rule.Validate(); err != nil {
		fail(w, 400, err.Error())
		return
	}
	var position []byte
	asOf := ""
	if r.Method == "PUT" {
		// A position from a backtest stays that backtest's.
		var symbol, entry string
		var price float64
		err := s.S.DB.QueryRow(ctx, `SELECT symbol,entry_date::text,entry_price,position,COALESCE(as_of::text,'') FROM position_reminders WHERE id=$1 AND user_id=$2`, id, uid).Scan(&symbol, &entry, &price, &position, &asOf)
		if errors.Is(err, pgx.ErrNoRows) {
			fail(w, 404, "找不到提醒")
			return
		}
		if err != nil {
			s.dbError(w, err)
			return
		}
		b.Symbol = symbol
		if asOf != "" || b.EntryDate == "" {
			b.EntryDate = entry
		}
		if asOf != "" || b.EntryPrice == 0 {
			b.EntryPrice = price
		}
	} else if b.RunID > 0 {
		var name string
		err := s.S.DB.QueryRow(ctx, `SELECT b.result->'positions'->$3,(SELECT left(max(step_key),10) FROM backtest_steps x WHERE x.run_id=b.id),COALESCE(b.result->'positions'->$3->>'entry_key','') FROM backtests b
			WHERE b.id=$1 AND `+backtestVisible+` AND b.result->'positions' ? $3`, b.RunID, uid, b.Symbol).Scan(&position, &asOf, &name)
		if errors.Is(err, pgx.ErrNoRows) {
			fail(w, 404, "這次回測結束時沒有持有這檔股票")
			return
		}
		if err != nil {
			s.dbError(w, err)
			return
		}
		var pos research.Position
		if err = json.Unmarshal(position, &pos); err != nil || len(name) < 10 || pos.EntryPrice <= 0 || pos.Cost <= 0 {
			fail(w, 400, "這筆持倉的紀錄不完整，無法加上提醒")
			return
		}
		b.EntryDate, b.EntryPrice = name[:10], pos.EntryPrice
	}
	today := store.TaipeiNow().Format(time.DateOnly)
	at, err := time.Parse(time.DateOnly, b.EntryDate)
	if err != nil || b.EntryDate > today || at.Year() < 2005 {
		fail(w, 400, "進場日需為 2005 年之後、今天以前的日期")
		return
	}
	if math.IsNaN(b.EntryPrice) || b.EntryPrice <= 0 || b.EntryPrice > 1e6 {
		fail(w, 400, "請填寫正確的進場價")
		return
	}
	var newest string
	err = s.S.DB.QueryRow(ctx, `SELECT COALESCE((SELECT max(date)::text FROM prices WHERE symbol=i.symbol),'') FROM instruments i WHERE i.symbol=$1 AND i.kind IN ('stock','etf') AND i.market IN ('twse','tpex')`, b.Symbol).Scan(&newest)
	if errors.Is(err, pgx.ErrNoRows) {
		fail(w, 400, "找不到這檔上市、上櫃股票")
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	// How it stands on the newest day there is, for the list at once. What
	// the rule reads may not be in yet: the evening's look decides.
	pos := research.OwnPosition(b.EntryDate, b.EntryPrice)
	if asOf != "" {
		if err = json.Unmarshal(position, &pos); err != nil {
			s.dbError(w, err)
			return
		}
	}
	var last []byte
	if newest >= b.EntryDate {
		days, err := research.FollowPosition(ctx, s.S, b.Symbol, pos, asOf, newest, b.Rule)
		if err != nil {
			s.dbError(w, err)
			return
		}
		if len(days) > 0 {
			last, _ = json.Marshal(days[len(days)-1])
		}
	}
	rule, _ := json.Marshal(b.Rule)
	if r.Method == "PUT" {
		_, err = s.S.DB.Exec(ctx, `UPDATE position_reminders SET note=$3,rule=$4,entry_date=$5::text::date,entry_price=$6,enabled=COALESCE($7,enabled),last=COALESCE($8,last),updated_at=now(),
			version=version+CASE WHEN rule IS DISTINCT FROM $4::jsonb OR entry_date<>$5::text::date OR entry_price<>$6 THEN 1 ELSE 0 END,
			checked_through=CASE WHEN rule IS DISTINCT FROM $4::jsonb OR entry_date<>$5::text::date OR entry_price<>$6 THEN NULL ELSE checked_through END
			WHERE id=$1 AND user_id=$2`, id, uid, b.Note, rule, b.EntryDate, b.EntryPrice, b.Enabled, last)
	} else {
		var run *int64
		var end *string
		if asOf != "" {
			run, end = &b.RunID, &asOf
		}
		err = s.S.DB.QueryRow(ctx, `INSERT INTO position_reminders(user_id,symbol,entry_date,entry_price,run_id,position,as_of,note,rule,last)
			SELECT $1,$2,$3::text::date,$4,$5,$6,$7::text::date,$8,$9,$10 WHERE (SELECT count(*) FROM position_reminders WHERE user_id=$1)<$11 RETURNING id`,
			uid, b.Symbol, b.EntryDate, b.EntryPrice, run, position, end, b.Note, rule, last, maxReminders).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			fail(w, 409, fmt.Sprintf("提醒最多 %d 筆，請先刪除不用的", maxReminders))
			return
		}
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"id": id})
}

func (s *Server) deletePositionReminder(w http.ResponseWriter, r *http.Request) {
	tag, err := s.S.DB.Exec(r.Context(), `DELETE FROM position_reminders WHERE id=$1 AND user_id=$2`, pathID(r), user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if tag.RowsAffected() == 0 {
		fail(w, 404, "找不到提醒")
		return
	}
	write(w, 200, map[string]bool{"ok": true})
}

// seePositionReminders marks the ones named, or all, as looked at.
func (s *Server) seePositionReminders(w http.ResponseWriter, r *http.Request) {
	var b struct {
		IDs []int64 `json:"ids"`
		All bool    `json:"all"`
	}
	if !decode(w, r, &b) {
		return
	}
	if b.IDs == nil {
		b.IDs = []int64{}
	}
	if _, err := s.S.DB.Exec(r.Context(), `UPDATE position_reminder_hits h SET seen_at=now() FROM position_reminders r WHERE r.id=h.reminder_id AND r.user_id=$1 AND h.seen_at IS NULL AND ($2 OR h.id=ANY($3))`, user(r).ID, b.All, b.IDs); err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]bool{"ok": true})
}
