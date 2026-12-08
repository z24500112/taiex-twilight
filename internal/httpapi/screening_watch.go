package httpapi

import (
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
)

// screeningWatchLimit covers every listed, OTC and emerging stock and ETF
// passing one screen; a run cannot match more.
const screeningWatchLimit = 5000

// screeningWatch adds the stocks a screening run matched to the member's
// watchlist groups. Groups only gain stocks: what they hold stays.
//
// A rules run (first pass or refinement) adds its own matched list, for the
// day on screen or, for a date range, every day's matches together. A Pine
// Screener run adds the symbols the page sends: the rows that pass the
// filters on screen, each of which must be a matched row of that run.
func (s *Server) screeningWatch(w http.ResponseWriter, r *http.Request) {
	var b struct {
		GroupIDs []int64  `json:"group_ids"`
		NewGroup string   `json:"new_group"`
		Scope    string   `json:"scope"`
		Date     string   `json:"date"`
		Symbols  []string `json:"symbols"`
	}
	if !decode(w, r, &b) {
		return
	}
	newGroup, named := watchGroupName(b.NewGroup)
	if b.NewGroup != "" && !named {
		fail(w, 400, "群組名稱限1～50字")
		return
	}
	if len(b.GroupIDs) == 0 && !named {
		fail(w, 400, "請至少選擇一個群組，或新增一個群組")
		return
	}
	uid := user(r).ID
	var pine, dayComplete, runComplete bool
	var day string
	e := s.S.DB.QueryRow(r.Context(), `SELECT s.definition ? 'pine', COALESCE(d.date::text,''), d.completed_at IS NOT NULL,
		COALESCE(j.state='completed',false) AND s.completed_at IS NOT NULL
		FROM screening_runs s LEFT JOIN jobs j ON j.id=s.job_id
		LEFT JOIN screening_run_days d ON d.run_id=s.id AND d.date::text=coalesce(nullif($3,''),s.date::text)
		WHERE s.id::text=$1 AND s.user_id=$2`, r.PathValue("id"), uid, b.Date).Scan(&pine, &day, &dayComplete, &runComplete)
	if e != nil {
		fail(w, 404, "找不到選股執行紀錄")
		return
	}
	var symbols []string
	if pine {
		if b.Scope != "" && b.Scope != "day" {
			fail(w, 400, "Pine 選股請直接指定要加入的股票")
			return
		}
		if symbols, e = screeningWatchSymbols(b.Symbols); e != nil {
			fail(w, 400, e.Error())
			return
		}
		var found int
		if e = s.S.DB.QueryRow(r.Context(), `SELECT count(DISTINCT r.symbol) FROM screening_results r JOIN instruments i ON i.symbol=r.symbol
			WHERE r.run_id=$1::text::bigint AND r.status='matched' AND r.symbol=ANY($2)`, r.PathValue("id"), symbols).Scan(&found); e != nil {
			s.dbError(w, e)
			return
		}
		if found != len(symbols) {
			fail(w, 400, "部分股票不在這次選股的符合清單，請重新整理後再加入")
			return
		}
	} else {
		if b.Symbols != nil {
			fail(w, 400, "條件選股會加入整份符合清單，不需指定股票")
			return
		}
		var date any
		switch b.Scope {
		case "", "day":
			if day == "" {
				fail(w, 400, "日期不在此次選股交易日內")
				return
			}
			if !dayComplete {
				fail(w, 409, "當日選股完成後才能加入自選")
				return
			}
			date = day
		case "range":
			if b.Date != "" {
				fail(w, 400, "整段加入請不要指定日期")
				return
			}
			if !runComplete {
				fail(w, 409, "整個區間完成後才能加入自選")
				return
			}
		default:
			fail(w, 400, "加入範圍無效")
			return
		}
		if e = s.S.DB.QueryRow(r.Context(), `SELECT COALESCE(array_agg(DISTINCT r.symbol ORDER BY r.symbol),'{}') FROM screening_results r
			JOIN instruments i ON i.symbol=r.symbol
			WHERE r.run_id=$1::text::bigint AND r.status='matched' AND ($2::date IS NULL OR r.date=$2::date)`, r.PathValue("id"), date).Scan(&symbols); e != nil {
			s.dbError(w, e)
			return
		}
		if len(symbols) == 0 {
			fail(w, 400, "沒有可加入的股票")
			return
		}
		if len(symbols) > screeningWatchLimit {
			fail(w, 400, fmt.Sprintf("一次最多加入%d檔", screeningWatchLimit))
			return
		}
	}

	tx, e := s.S.DB.Begin(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer tx.Rollback(r.Context())
	if e = lockWatch(r.Context(), tx, uid); e != nil {
		s.dbError(w, e)
		return
	}
	ids := append([]int64{}, b.GroupIDs...)
	var created int64
	if named {
		var position int
		if e = tx.QueryRow(r.Context(), `SELECT LEAST(COALESCE(max(position)+1,0),10000) FROM watchlist_groups WHERE user_id=$1`, uid).Scan(&position); e != nil {
			s.dbError(w, e)
			return
		}
		created, e = createWatchGroup(r.Context(), tx, uid, newGroup, position)
		if errors.Is(e, errWatchGroupLimit) {
			fail(w, 400, e.Error())
			return
		}
		if e != nil {
			fail(w, 409, "群組名稱重複，請換一個名稱")
			return
		}
		ids = append(ids, created)
	}
	if ids, e = watchGroupsFor(r.Context(), tx, uid, ids); e != nil {
		fail(w, 400, e.Error())
		return
	}
	added, e := addWatchMembers(r.Context(), tx, uid, ids, symbols)
	if e != nil {
		s.dbError(w, e)
		return
	}
	groups := []map[string]any{}
	rows, e := tx.Query(r.Context(), `SELECT id,name FROM watchlist_groups WHERE user_id=$1 AND id=ANY($2) ORDER BY position,id`, uid, ids)
	if e != nil {
		s.dbError(w, e)
		return
	}
	for rows.Next() {
		var id int64
		var name string
		if e = rows.Scan(&id, &name); e != nil {
			rows.Close()
			s.dbError(w, e)
			return
		}
		groups = append(groups, map[string]any{"id": id, "name": name})
	}
	rows.Close()
	if e = rows.Err(); e != nil {
		s.dbError(w, e)
		return
	}
	if e = tx.Commit(r.Context()); e != nil {
		s.dbError(w, e)
		return
	}
	out := map[string]any{"added": added, "existing": len(symbols) - added, "total": len(symbols), "groups": groups}
	if created != 0 {
		out["new_group_id"] = created
	}
	write(w, 200, out)
}

// screeningWatchSymbols checks and de-duplicates the symbols a Pine Screener
// page sends.
func screeningWatchSymbols(in []string) ([]string, error) {
	if len(in) == 0 {
		return nil, errors.New("沒有可加入的股票")
	}
	seen := map[string]bool{}
	out := []string{}
	for _, symbol := range in {
		if symbol == "" || len(symbol) > 32 || strings.TrimSpace(symbol) != symbol {
			return nil, errors.New("股票代碼格式不正確")
		}
		if !seen[symbol] {
			seen[symbol] = true
			out = append(out, symbol)
		}
	}
	if len(out) > screeningWatchLimit {
		return nil, fmt.Errorf("一次最多加入%d檔", screeningWatchLimit)
	}
	sort.Strings(out)
	return out, nil
}
