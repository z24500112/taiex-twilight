package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/research"
	"twstock/internal/store"
)

func (s *Server) validateScreenGroups(w http.ResponseWriter, r *http.Request, tx pgx.Tx, d *research.ScreenDefinition) bool {
	if d.WatchGroupIDs == nil {
		return true
	}
	ids, err := watchGroupsFor(r.Context(), tx, user(r).ID, d.WatchGroupIDs)
	if errors.Is(err, errWatchGroupUnavailable) {
		fail(w, 400, err.Error())
		return false
	}
	if err != nil {
		s.dbError(w, err)
		return false
	}
	d.WatchGroupIDs = ids
	return true
}

func (s *Server) screeners(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if r.Method == "GET" {
		rows, e := s.S.JSON(r.Context(), `SELECT to_jsonb(s) FROM screeners s WHERE user_id=$1 AND ($2='' OR id::text=$2) ORDER BY updated_at DESC,id DESC`, user(r).ID, id)
		if e != nil {
			s.dbError(w, e)
			return
		}
		if id != "" {
			if len(rows) == 0 {
				fail(w, 404, "找不到選股範本")
				return
			}
			write(w, 200, rows[0])
		} else {
			write(w, 200, map[string]any{"items": rows})
		}
		return
	}
	var b struct {
		Name       string                    `json:"name"`
		Definition research.ScreenDefinition `json:"definition"`
	}
	b.Definition.HornLookback = research.DefaultScreen().HornLookback
	if !decode(w, r, &b) {
		return
	}
	b.Name = strings.TrimSpace(b.Name)
	if len([]rune(b.Name)) < 1 || len([]rune(b.Name)) > 100 {
		fail(w, 400, "範本名稱需為1～100字")
		return
	}
	if e := b.Definition.Validate(); e != nil {
		fail(w, 400, e.Error())
		return
	}
	tx, e := s.S.DB.Begin(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer tx.Rollback(r.Context())
	if !s.validateScreenGroups(w, r, tx, &b.Definition) {
		return
	}
	raw, _ := json.Marshal(b.Definition)
	var sid int64
	if r.Method == "PUT" {
		e = tx.QueryRow(r.Context(), `UPDATE screeners SET name=$1,definition=$2,updated_at=now() WHERE id::text=$3 AND user_id=$4 RETURNING id`, b.Name, raw, id, user(r).ID).Scan(&sid)
	} else {
		e = tx.QueryRow(r.Context(), `INSERT INTO screeners(user_id,name,definition) VALUES($1,$2,$3) RETURNING id`, user(r).ID, b.Name, raw).Scan(&sid)
	}
	if e == nil {
		e = tx.Commit(r.Context())
	}
	if e != nil {
		if errors.Is(e, pgx.ErrNoRows) {
			fail(w, 404, "找不到選股範本")
		} else {
			s.dbError(w, e)
		}
		return
	}
	write(w, 200, map[string]any{"id": sid})
}

type screeningRequest struct {
	ParentRunID *int64 `json:"parent_run_id"`
	// Recent takes that many trading days back from the latest market day.
	Recent *int   `json:"recent"`
	Date   string `json:"date"`
	// Scope "range" with a parent run refines every trading day of that
	// range run, each day from the stocks the parent matched that day.
	Scope      string                    `json:"scope"`
	Start      *string                   `json:"start"`
	End        *string                   `json:"end"`
	Definition research.ScreenDefinition `json:"definition"`
	// Name is the 選股範本's name in the editor; a refinement without one
	// keeps its parent's.
	Name string `json:"name"`
	// Intraday runs the screening on today's live quotes (今天盤中); a
	// refinement of such a run is one too (intraday-fields-v1).
	Intraday bool `json:"intraday"`
}

func (s *Server) screeningDates(w http.ResponseWriter, r *http.Request, b screeningRequest) []string {
	if b.Scope != "" && b.Scope != "day" && b.Scope != "range" || b.Scope == "range" && b.ParentRunID == nil {
		fail(w, 400, "篩選範圍無效")
		return nil
	}
	if b.Scope == "range" {
		return s.screeningParentDays(w, r, b)
	}
	if b.Intraday {
		if b.Recent != nil || b.Start != nil || b.End != nil || b.Date != "" || b.ParentRunID != nil || b.Definition.Pine != nil {
			fail(w, 400, "今天盤中只能用條件選股，日期固定為今天")
			return nil
		}
		if !b.Definition.HasIntraday() {
			fail(w, 400, "今天盤中需要至少一個盤中價欄位")
			return nil
		}
		date, err := research.IntradayScreenDate(r.Context(), s.S, store.TaipeiNow())
		if err != nil {
			fail(w, 400, err.Error())
			return nil
		}
		return []string{date}
	}
	if b.Recent != nil {
		if b.Start != nil || b.End != nil || b.Date != "" || b.ParentRunID != nil {
			fail(w, 400, "固定天數不能與分析日期、區間或二次篩選同時使用")
			return nil
		}
		dates, err := research.ScreenRecentDates(r.Context(), s.S, *b.Recent)
		if err != nil {
			fail(w, 400, err.Error())
			return nil
		}
		return dates
	}
	if b.Start != nil || b.End != nil {
		if b.Start == nil || b.End == nil || b.Date != "" || b.ParentRunID != nil {
			fail(w, 400, "區間選股須同時填寫起迄日；指定單日及二次篩選請使用分析日期")
			return nil
		}
		dates, err := research.ScreenDates(r.Context(), s.S, *b.Start, *b.End)
		if err != nil {
			fail(w, 400, err.Error())
			return nil
		}
		return dates
	}
	if b.ParentRunID == nil {
		screenDate := research.ScreenDate
		if b.Definition.Pine != nil {
			screenDate = func(ctx context.Context, s *store.Store, requested string) (string, error) {
				return research.PineScreenDate(ctx, s, requested, store.TaipeiNow())
			}
		}
		date, err := screenDate(r.Context(), s.S, b.Date)
		if err != nil {
			fail(w, 400, err.Error())
			return nil
		}
		return []string{date}
	}
	var date *string
	var completed, matched bool
	err := s.S.DB.QueryRow(r.Context(), `SELECT d.date::text, d.completed_at IS NOT NULL,
		EXISTS(SELECT 1 FROM screening_results WHERE run_id=s.id AND date=d.date AND status='matched')
		FROM screening_runs s LEFT JOIN screening_run_days d ON d.run_id=s.id AND d.date::text=coalesce(nullif($3,''),s.date::text)
		WHERE s.id=$1 AND s.user_id=$2`, *b.ParentRunID, user(r).ID, b.Date).Scan(&date, &completed, &matched)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		fail(w, 404, "找不到來源選股紀錄")
	case err != nil:
		s.dbError(w, err)
	case date == nil:
		fail(w, 400, "二次篩選須使用上一輪的分析日期")
	case !completed:
		fail(w, 409, "請等待來源日期選股完成後再篩選")
	case !matched:
		fail(w, 409, "來源日期沒有符合的股票")
	default:
		return []string{*date}
	}
	return nil
}

// screeningRuns lists the member's condition screenings, newest first, for
// opening an earlier result again: what each judged, how far it is, the
// matches of its last day and, for a range, the stocks matched on any day.
// The Pine Screener's runs have their own list (pineScreenRuns).
func (s *Server) screeningRuns(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	page, size := boundedInt(q.Get("page"), 1, 1, 100000), boundedInt(q.Get("page_size"), 10, 1, 50)
	items, err := s.S.JSON(r.Context(), `SELECT jsonb_build_object('id',s.id,'name',s.name,'created_at',s.created_at,'date',s.date,
		'range_start',s.range_start,'range_end',s.range_end,'parent_run_id',s.parent_run_id,'definition',s.definition,'intraday',s.intraday,'data_time',s.data_time,
		'completed_at',s.completed_at,'state',j.state,'done',j.done,'total',j.total,
		'days',(SELECT count(*) FROM screening_run_days d WHERE d.run_id=s.id),
		'matched',(SELECT count(*) FROM screening_results x WHERE x.run_id=s.id AND x.date=s.date AND x.status='matched'),
		'matched_symbols',CASE WHEN s.range_start IS NOT NULL THEN
			(SELECT count(DISTINCT x.symbol) FROM screening_results x WHERE x.run_id=s.id AND x.status='matched') END,
		'total_count',count(*) OVER())
		FROM screening_runs s LEFT JOIN jobs j ON j.id=s.job_id
		WHERE s.user_id=$1 AND NOT s.definition ? 'pine' ORDER BY s.id DESC LIMIT $2 OFFSET $3`, user(r).ID, size, (page-1)*size)
	if err != nil {
		s.dbError(w, err)
		return
	}
	total := 0.0
	for _, item := range items {
		total, _ = item["total_count"].(float64)
		delete(item, "total_count")
	}
	if len(items) == 0 && page > 1 {
		// A page past the end still tells how many there are.
		if err = s.S.DB.QueryRow(r.Context(), `SELECT count(*) FROM screening_runs WHERE user_id=$1 AND NOT definition ? 'pine'`, user(r).ID).Scan(&total); err != nil {
			s.dbError(w, err)
			return
		}
	}
	write(w, 200, map[string]any{"items": items, "total": total, "page": page, "page_size": size})
}

// screeningParentDays lists the trading days of a finished range run for a
// refinement of the whole range. A day the parent matched nothing on stays in
// the list with no candidates, so both runs show the same days.
func (s *Server) screeningParentDays(w http.ResponseWriter, r *http.Request, b screeningRequest) []string {
	if b.Date != "" || b.Start != nil || b.End != nil || b.Recent != nil {
		fail(w, 400, "整個區間的二次篩選沿用上一輪的交易日，請不要另外指定日期")
		return nil
	}
	var ranged, completed, matched bool
	var dates []string
	err := s.S.DB.QueryRow(r.Context(), `SELECT s.range_start IS NOT NULL,
		COALESCE(j.state='completed',false) AND s.completed_at IS NOT NULL,
		EXISTS(SELECT 1 FROM screening_results WHERE run_id=s.id AND status='matched'),
		COALESCE((SELECT array_agg(d.date::text ORDER BY d.date) FROM screening_run_days d WHERE d.run_id=s.id),'{}')
		FROM screening_runs s LEFT JOIN jobs j ON j.id=s.job_id
		WHERE s.id=$1 AND s.user_id=$2`, *b.ParentRunID, user(r).ID).Scan(&ranged, &completed, &matched, &dates)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		fail(w, 404, "找不到來源選股紀錄")
	case err != nil:
		s.dbError(w, err)
	case !ranged || len(dates) == 0:
		fail(w, 400, "上一輪不是區間選股，請改用分析日期做二次篩選")
	case !completed:
		fail(w, 409, "請等待整個區間選股完成後再篩選")
	case !matched:
		fail(w, 409, "整個區間沒有符合的股票")
	default:
		return dates
	}
	return nil
}

func (s *Server) screeningRun(w http.ResponseWriter, r *http.Request) {
	var b screeningRequest
	b.Definition.HornLookback = research.DefaultScreen().HornLookback
	if !decode(w, r, &b) {
		return
	}
	if err := b.Definition.Validate(); err != nil {
		fail(w, 400, err.Error())
		return
	}
	if b.Name = strings.TrimSpace(b.Name); len([]rune(b.Name)) > 100 {
		fail(w, 400, "範本名稱最多100字")
		return
	}
	if b.Definition.Pine != nil && (b.Recent != nil || b.Start != nil || b.End != nil) {
		fail(w, 400, "Pine 選股器計算一個分析日期，請改用分析日期")
		return
	}
	// A refinement of a live run reads the live quotes again, on its day only.
	intraday := b.Intraday
	if b.ParentRunID != nil && !intraday {
		var parentDate string
		err := s.S.DB.QueryRow(r.Context(), `SELECT intraday,date::text FROM screening_runs WHERE id=$1 AND user_id=$2`, *b.ParentRunID, user(r).ID).Scan(&intraday, &parentDate)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			s.dbError(w, err)
			return
		}
		if intraday {
			if today, err := research.IntradayScreenDate(r.Context(), s.S, store.TaipeiNow()); err != nil || today != parentDate || !b.Definition.HasIntraday() {
				fail(w, 409, "盤中選股只能在當天、正式日資料匯入前做二次篩選，且條件須含盤中價欄位")
				return
			}
		}
	}
	dates := s.screeningDates(w, r, b)
	if len(dates) == 0 {
		return
	}
	last := dates[len(dates)-1]
	if r.URL.Path == "/api/v1/screening-check" {
		// Asked before the run: is what its conditions read in yet?
		if b.Definition.Pine != nil {
			write(w, 200, research.Readiness{Start: dates[0], End: last, Items: []research.BehindSource{}})
			return
		}
		now := store.TaipeiNow()
		today := now.Format(time.DateOnly)
		newest := b.ParentRunID == nil && (b.Recent != nil || b.End != nil && *b.End >= today || b.End == nil && (b.Date == "" || b.Date >= today))
		ready, err := research.CheckReadiness(r.Context(), s.S, research.ScreenNeed(b.Definition, dates[0], last, newest, intraday), now)
		if err != nil {
			s.dbError(w, err)
			return
		}
		write(w, 200, ready)
		return
	}
	if b.Recent != nil || b.Scope == "range" {
		// A fixed span, and a refinement of a whole range, is a range
		// screening over those trading days.
		b.Start, b.End = &dates[0], &last
	}
	tx, err := s.S.DB.BeginTx(r.Context(), pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer tx.Rollback(r.Context())
	if !s.validateScreenGroups(w, r, tx, &b.Definition) {
		return
	}
	if r.URL.Path == "/api/v1/screening-universe" {
		stocks, err := research.ScreenUniverse(r.Context(), tx, b.Definition, last, user(r).ID, b.ParentRunID)
		if err != nil {
			s.dbError(w, err)
			return
		}
		symbols := make([]string, len(stocks))
		for i, stock := range stocks {
			symbols[i] = stock.Symbol
		}
		write(w, 200, map[string]any{"symbols": symbols, "date": last})
		return
	}
	version := research.EngineVersion
	if b.Definition.Pine != nil {
		var ok bool
		if version, ok = s.preparePineScreen(w, r, tx, b.Definition.Pine); !ok {
			return
		}
	}
	requested := b.Date
	if b.End != nil {
		requested = *b.End
	} else if requested == "" {
		requested = last
	}
	var rid, jid int64
	err = tx.QueryRow(r.Context(), `INSERT INTO screening_runs(user_id,requested_date,date,range_start,range_end,definition,engine_version,revision,parent_run_id,name,intraday)
		VALUES($1,$2,$3,$4,$5,$6,$7,(SELECT last_value FROM data_revision_seq),$8,
			COALESCE(NULLIF($9,''),(SELECT p.name FROM screening_runs p WHERE p.id=$8 AND p.user_id=$1),''),$10) RETURNING id`,
		user(r).ID, requested, last, b.Start, b.End, b.Definition, version, b.ParentRunID, b.Name, intraday).Scan(&rid)
	if err != nil {
		s.dbError(w, err)
		return
	}
	total := 0
	for _, date := range dates {
		stocks, err := research.ScreenUniverse(r.Context(), tx, b.Definition, date, user(r).ID, b.ParentRunID)
		if err != nil {
			s.dbError(w, err)
			return
		}
		if stocks == nil {
			stocks = []research.Instrument{}
		}
		if _, err = tx.Exec(r.Context(), `INSERT INTO screening_run_days(run_id,date,universe) VALUES($1,$2,$3)`, rid, date, stocks); err != nil {
			s.dbError(w, err)
			return
		}
		total += len(stocks)
	}
	err = tx.QueryRow(r.Context(), `INSERT INTO jobs(kind,params,created_by,total,message) VALUES('screening',jsonb_build_object('run_id',$1::bigint),$2,$3,'等待本機選股') RETURNING id`, rid, user(r).ID, total).Scan(&jid)
	if err == nil {
		_, err = tx.Exec(r.Context(), `UPDATE screening_runs SET job_id=$1 WHERE id=$2`, jid, rid)
	}
	if err == nil {
		err = tx.Commit(r.Context())
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 202, map[string]any{"id": rid, "job_id": jid, "date": last, "total": total})
}

// screeningRecentDates previews a fixed span: its first and last trading day.
func (s *Server) screeningRecentDates(w http.ResponseWriter, r *http.Request) {
	n, err := strconv.Atoi(r.URL.Query().Get("recent"))
	if err != nil {
		fail(w, 400, "請指定固定天數")
		return
	}
	dates, err := research.ScreenRecentDates(r.Context(), s.S, n)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	write(w, 200, map[string]any{"start": dates[0], "end": dates[len(dates)-1], "count": len(dates)})
}

func (s *Server) screeningResult(w http.ResponseWriter, r *http.Request) {
	rid := r.PathValue("id")
	// The member reads their own runs; an administrator reads every member's
	// from the data center (user, 2026-12-21), and only reads them.
	rows, e := s.S.JSON(r.Context(), `SELECT to_jsonb(s)||jsonb_build_object('state',j.state,'done',j.done,'total',j.total,'message',j.message,
		'selected_date',d.date,'day_complete',d.completed_at IS NOT NULL,'mine',s.user_id=$2,
		'owner',(SELECT COALESCE(NULLIF(u.display_name,''),u.username) FROM users u WHERE u.id=s.user_id)) FROM screening_runs s JOIN jobs j ON j.id=s.job_id
		LEFT JOIN screening_run_days d ON d.run_id=s.id AND d.date::text=coalesce(nullif($3,''),s.date::text)
		WHERE s.id::text=$1 AND (s.user_id=$2 OR $4)`, rid, user(r).ID, r.URL.Query().Get("date"), user(r).admin())
	if e != nil {
		s.dbError(w, e)
		return
	}
	if len(rows) == 0 {
		fail(w, 404, "找不到選股執行紀錄")
		return
	}
	run := rows[0]
	date, ok := run["selected_date"].(string)
	if !ok {
		fail(w, 400, "日期不在此次選股交易日內")
		return
	}
	if sym := r.PathValue("symbol"); sym != "" {
		items, e := s.S.JSON(r.Context(), `SELECT payload FROM screening_results WHERE run_id::text=$1 AND symbol=$2 AND date=$3`, rid, sym, date)
		if e != nil {
			s.dbError(w, e)
			return
		}
		if len(items) == 0 {
			fail(w, 404, "找不到該股結果")
			return
		}
		write(w, 200, items[0])
		return
	}
	export := strings.HasSuffix(r.URL.Path, "/export")
	if !export && !strings.HasSuffix(r.URL.Path, "/results") {
		days, e := s.S.JSON(r.Context(), `SELECT to_jsonb(t) FROM (
			SELECT d.date,d.total,d.completed_at,count(r.symbol) done,
			count(*) FILTER(WHERE r.status='matched') matched,count(*) FILTER(WHERE r.status='unmatched') unmatched,
			count(*) FILTER(WHERE r.status='unknown') unknown FROM screening_run_days d
			LEFT JOIN screening_results r ON (r.run_id,r.date)=(d.run_id,d.date)
			WHERE d.run_id=$1 GROUP BY d.run_id,d.date ORDER BY d.date)t`, rid)
		if e != nil {
			s.dbError(w, e)
			return
		}
		run["days"] = days
		if run["range_start"] != nil {
			// What adding the whole range to a watchlist adds: a stock matched on several days counts once.
			var symbols int
			if e = s.S.DB.QueryRow(r.Context(), `SELECT count(DISTINCT symbol) FROM screening_results WHERE run_id=$1::text::bigint AND status='matched'`, rid).Scan(&symbols); e != nil {
				s.dbError(w, e)
				return
			}
			run["matched_symbols"] = symbols
		}
		for _, day := range days {
			if day["date"] == date {
				counts := []map[string]any{}
				for _, status := range []string{"matched", "unmatched", "unknown"} {
					if day[status] != float64(0) {
						counts = append(counts, map[string]any{"status": status, "count": day[status]})
					}
				}
				run["counts"] = counts
				break
			}
		}
		run["data_updated"] = s.S.CurrentRevision(r.Context()) > int64(run["revision"].(float64))
		write(w, 200, run)
		return
	}
	params := r.URL.Query()
	status := params.Get("status")
	if export && !params.Has("status") {
		status = "matched"
	}
	if status != "" && status != "matched" && status != "unmatched" && status != "unknown" {
		fail(w, 400, "分類不正確")
		return
	}
	order := screeningOrder(params, run["definition"].(map[string]any)["descending"] != false)
	const resultFilter = " FROM screening_results WHERE run_id=$1::text::bigint AND ($2='' OR status=$2) AND ($3::date IS NULL OR date=$3)"
	if export {
		var exportDate any = date
		filenameDate := date
		switch params.Get("scope") {
		case "", "day":
			if run["day_complete"] != true {
				fail(w, 409, "當日選股完成後才能匯出")
				return
			}
		case "range":
			if params.Has("date") {
				fail(w, 400, "整段匯出請僅指定區間範圍")
				return
			}
			if run["state"] != "completed" || run["completed_at"] == nil {
				fail(w, 409, "整個區間完成後才能匯出")
				return
			}
			exportDate = nil
			if start, ok := run["range_start"].(string); ok {
				filenameDate = start + "_" + run["range_end"].(string)
			}
		default:
			fail(w, 400, "匯出範圍無效")
			return
		}
		s.exportScreening(w, r, run, status, resultFilter+order, exportDate, filenameDate)
		return
	}
	size := boundedInt(r.URL.Query().Get("page_size"), 50, 1, 100)
	if size != 25 && size != 50 && size != 100 {
		size = 50
	}
	page := boundedInt(r.URL.Query().Get("page"), 1, 1, 100000)
	items, e := s.S.JSON(r.Context(), "SELECT payload-'sources'-'revisions'"+resultFilter+order+" LIMIT $4 OFFSET $5", rid, status, date, size, (page-1)*size)
	if e != nil {
		s.dbError(w, e)
		return
	}
	var total int
	if e = s.S.DB.QueryRow(r.Context(), "SELECT count(*)"+resultFilter, rid, status, date).Scan(&total); e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"items": items, "total": total, "page": page, "page_size": size, "total_pages": max(1, (total+size-1)/size)})
}

func screeningOrder(params url.Values, descending bool) string {
	column := "sort_value"
	switch params.Get("sort") {
	case "paid_capital":
		column = "(payload->>'paid_capital')::bigint"
	case "symbol":
		column = "symbol"
	case "close", "amount", "volume_lots", "change_rate":
		column = "(payload->>'" + params.Get("sort") + "')::double precision"
	}
	dir := "DESC"
	if params.Get("direction") == "asc" {
		dir = "ASC"
	} else if params.Get("direction") == "" && !descending {
		dir = "ASC"
	}
	return " ORDER BY date ASC," + column + " " + dir + " NULLS LAST,symbol"
}
