package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"
	"twstock/internal/analysis"

	"github.com/jackc/pgx/v5"
)

// marginLevelsKey is the settings row holding the margin ratio levels of
// each capital tier, in percent: {"large":{"danger":6,"extreme":12,"floor":6},...}.
const marginLevelsKey = "margin-ratio-levels"

var marginTierNames = map[string]string{"large": "大型股", "medium": "中型股", "mid_small": "中小型股", "small": "小型股"}
var marginTierRanges = map[string]string{"large": "股本 50 億元以上", "medium": "超過 20 億、未滿 50 億元", "mid_small": "超過 10 億至 20 億元", "small": "10 億元以下"}

// marginLevels reads every tier's levels, the defaults where none are set,
// and when they were last saved.
func (s *Server) marginLevels(ctx context.Context) (map[string]analysis.MarginLevels, *time.Time, error) {
	levels := map[string]analysis.MarginLevels{}
	for _, tier := range analysis.MarginTiers {
		levels[tier] = analysis.DefaultMarginLevels
	}
	var raw []byte
	var updated time.Time
	err := s.S.DB.QueryRow(ctx, `SELECT value,updated_at FROM settings WHERE key=$1`, marginLevelsKey).Scan(&raw, &updated)
	if errors.Is(err, pgx.ErrNoRows) {
		return levels, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	saved := map[string]analysis.MarginLevels{}
	if err = json.Unmarshal(raw, &saved); err != nil {
		return nil, nil, err
	}
	for tier, l := range saved {
		if _, known := levels[tier]; known && l.Valid() {
			levels[tier] = l
		}
	}
	return levels, &updated, nil
}

func marginLevelsBody(levels map[string]analysis.MarginLevels, updated *time.Time) map[string]any {
	tiers := []map[string]any{}
	for _, tier := range analysis.MarginTiers {
		l := levels[tier]
		tiers = append(tiers, map[string]any{"id": tier, "name": marginTierNames[tier], "range": marginTierRanges[tier], "danger": l.Danger, "extreme": l.Extreme, "floor": l.Floor})
	}
	return map[string]any{"tiers": tiers, "defaults": analysis.DefaultMarginLevels, "updated_at": updated, "span": analysis.MarginHighSpan, "count": analysis.MarginHighCount, "baseline_days": analysis.MarginBaselineDays}
}

func (s *Server) marginLevelsGet(w http.ResponseWriter, r *http.Request) {
	levels, updated, err := s.marginLevels(r.Context())
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, marginLevelsBody(levels, updated))
}

// marginLevelsSave sets every tier's levels at once (administrators only).
func (s *Server) marginLevelsSave(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Tiers map[string]analysis.MarginLevels `json:"tiers"`
	}
	if !decode(w, r, &b) {
		return
	}
	if len(b.Tiers) != len(analysis.MarginTiers) {
		fail(w, 400, "請設定全部四個股本級距")
		return
	}
	for _, tier := range analysis.MarginTiers {
		l, found := b.Tiers[tier]
		if !found {
			fail(w, 400, "請設定全部四個股本級距")
			return
		}
		if !l.Valid() {
			fail(w, 400, marginTierNames[tier]+"：比例需介於 0 到 100%、最多兩位小數，且危險需低於極度危險")
			return
		}
	}
	value, _ := json.Marshal(b.Tiers)
	tx, err := s.S.DB.Begin(r.Context())
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer tx.Rollback(context.Background())
	if _, err = tx.Exec(r.Context(), `INSERT INTO settings(key,value,updated_at) VALUES($1,$2,now()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()`, marginLevelsKey, value); err != nil {
		s.dbError(w, err)
		return
	}
	if _, err = tx.Exec(r.Context(), `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$1,'margin_ratio_levels','更新融資比例設定')`, user(r).ID); err != nil {
		s.dbError(w, err)
		return
	}
	if err = tx.Commit(r.Context()); err != nil {
		s.dbError(w, err)
		return
	}
	s.marginLevelsGet(w, r)
}

// marginRatio serves the daily margin and short ratios against the
// exchanges' issued shares, the confirmed swing highs, and the average high,
// graded by the levels of the stock's capital tier on the end date.
func (s *Server) marginRatio(w http.ResponseWriter, r *http.Request) {
	start, end, ok := s.ownershipRange(w, r, 12)
	if !ok {
		return
	}
	symbol := r.PathValue("symbol")
	ctx := r.Context()
	var kind, tier string
	if e := s.S.DB.QueryRow(ctx, `SELECT i.kind,COALESCE(c.capital_tier,'') FROM instruments i LEFT JOIN LATERAL capital_at(i.symbol,i.kind,$2::date) c ON true WHERE i.symbol=$1`, symbol, end).Scan(&kind, &tier); e != nil {
		if errors.Is(e, pgx.ErrNoRows) {
			fail(w, 404, "找不到這檔股票")
			return
		}
		s.dbError(w, e)
		return
	}
	all, updated, e := s.marginLevels(ctx)
	if e != nil {
		s.dbError(w, e)
		return
	}
	levels, tiered := all[tier]
	if !tiered {
		levels = analysis.DefaultMarginLevels
	}
	stamp := "default"
	if updated != nil {
		stamp = fmt.Sprint(updated.UnixNano())
	}
	revision := s.S.CurrentRevision(ctx)
	s.cached(w, r, fmt.Sprintf("margin-ratio:%s:%s:%s:%d:%s", symbol, start, end, revision, stamp), func() (any, error) {
		body := map[string]any{"symbol": symbol, "start": start, "end": end, "kind": kind, "tier": tier, "tier_name": marginTierNames[tier], "levels": levels,
			"span": analysis.MarginHighSpan, "count": analysis.MarginHighCount, "baseline_days": analysis.MarginBaselineDays,
			"algorithm": analysis.MarginRatioVersion, "data_version": revision, "unit": "比例為百分比；餘額為張",
			"note": "融資、融券占股本比＝餘額 ÷ 交易所公告發行股數。高點為左右各 5 根日 K 的波段高點，第 5 根走完才確定；平均高點取確定高點中融資比例達排除門檻的最近 12 次。"}
		if kind != "stock" {
			body["items"], body["highs"], body["reason"] = []any{}, []any{}, "不適用：只計算股票"
			return body, nil
		}
		rows, e := s.S.JSON(ctx, `WITH records AS(SELECT DISTINCT ON(date) date,payload FROM dataset_records
  WHERE dataset='TaiwanStockMarginPurchaseShortSale' AND symbol=$1 AND date<=$2::date ORDER BY date,fetched_at DESC,revision DESC)
 SELECT jsonb_build_object('date',p.date,'high',p.high,'margin',(m.payload->>'MarginPurchaseTodayBalance')::numeric,
  'short',(m.payload->>'ShortSaleTodayBalance')::numeric,'issued',sh.issued,'issued_date',COALESCE(sh.date::text,''))
 FROM prices p LEFT JOIN records m ON m.date=p.date
 LEFT JOIN LATERAL(SELECT date,issued FROM shares WHERE symbol=$1 AND date<=p.date ORDER BY date DESC LIMIT 1)sh ON true
 WHERE p.symbol=$1 AND p.date<=$2::date ORDER BY p.date`, symbol, end)
		if e != nil {
			return nil, e
		}
		b, _ := json.Marshal(rows)
		var days []analysis.MarginRatioDay
		if e = json.Unmarshal(b, &days); e != nil {
			return nil, e
		}
		points, highs := analysis.DeriveMarginRatio(days, levels)
		items, shown := []analysis.MarginRatioPoint{}, []analysis.MarginHigh{}
		for _, p := range points {
			if p.Date >= start {
				items = append(items, p)
			}
		}
		for _, h := range highs {
			if h.Date >= start {
				shown = append(shown, h)
			}
		}
		body["items"], body["highs"] = items, shown
		return body, nil
	})
}
