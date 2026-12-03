package httpapi

import (
	"net/http"
	"twstock/internal/provider"
)

// Page source evidence by complete days and decompress only days intersecting
// the requested page. Price levels and original row ordering remain available.
func (s *Server) archivedBranchData(w http.ResponseWriter, r *http.Request, d provider.Dataset, symbol, start, end, broker string, page, size int) bool {
	ctx := r.Context()
	var exists bool
	if e := s.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM broker_branch_archives a JOIN broker_branch_days d USING(symbol,date,revision) WHERE symbol=$1 AND date BETWEEN $2 AND $3) OR EXISTS(SELECT 1 FROM broker_branch_supplements WHERE symbol=$1 AND date BETWEEN $2 AND $3)`, symbol, start, end).Scan(&exists); e != nil {
		s.dbError(w, e)
		return true
	}
	if !exists {
		return false
	}
	type day struct {
		date           string
		revision       int64
		count          int
		fetched        string
		source         string
		levelsComplete bool
	}
	days := []day{}
	total := 0
	rs, e := s.S.DB.Query(ctx, `SELECT d.date::text,d.revision,d.fetched_at::text,d.source,d.row_count>0,
 CASE WHEN $4='' THEN d.row_count WHEN a.revision IS NOT NULL THEN COALESCE((SELECT (v->>4)::int FROM jsonb_array_elements(a.totals)v WHERE v->>0=$4),0)
 WHEN s.revision IS NOT NULL THEN (SELECT count(*)::int FROM jsonb_array_elements(s.levels) v WHERE v->>'securities_trader_id'=$4)
 ELSE (SELECT count(*)::int FROM dataset_records x WHERE x.dataset='TaiwanStockTradingDailyReport' AND x.symbol=d.symbol AND x.date=d.date AND x.payload->>'securities_trader_id'=$4) END
 FROM effective_broker_branch_days d LEFT JOIN broker_branch_archives a USING(symbol,date,revision) LEFT JOIN broker_branch_supplements s USING(symbol,date,revision)
 WHERE d.symbol=$1 AND d.date BETWEEN $2 AND $3 ORDER BY d.date DESC`, symbol, start, end, broker)
	if e != nil {
		s.dbError(w, e)
		return true
	}
	for rs.Next() {
		var v day
		if e = rs.Scan(&v.date, &v.revision, &v.fetched, &v.source, &v.levelsComplete, &v.count); e != nil {
			rs.Close()
			s.dbError(w, e)
			return true
		}
		days = append(days, v)
		total += v.count
	}
	rs.Close()
	if e = rs.Err(); e != nil {
		s.dbError(w, e)
		return true
	}
	ranking, e := s.S.JSON(ctx, `SELECT jsonb_build_object('id',branch_id,'name',max(name),'buy',sum(buy),'sell',sum(sell),'net',sum(buy-sell)) FROM effective_broker_branch_daily WHERE symbol=$1 AND date BETWEEN $2 AND $3 AND ($4='' OR branch_id=$4) GROUP BY branch_id ORDER BY sum(buy-sell) DESC,branch_id COLLATE "C"`, symbol, start, end, func() string {
		if r.URL.Query().Get("view") == "summary" {
			return ""
		}
		return broker
	}())
	if e != nil {
		s.dbError(w, e)
		return true
	}
	source := "FinMind 完整分點原始資料"
	partialLevels := false
	for _, day := range days {
		if !day.levelsComplete {
			partialLevels = true
		}
		if day.source != "FinMind" {
			source = "依日期採用原始分點或經核對的分點日合計"
		}
	}
	status := "not_loaded"
	if total > 0 {
		status = "available"
	}
	if partialLevels {
		status = "partial"
	}
	if r.URL.Query().Get("view") == "summary" {
		series, e := s.S.JSON(ctx, `SELECT jsonb_build_object('_date',date,'buy',sum(buy),'sell',sum(sell),'net_lots',sum(buy-sell)/1000.0) FROM effective_broker_branch_daily WHERE symbol=$1 AND date BETWEEN $2 AND $3 AND ($4='' OR branch_id=$4) GROUP BY date ORDER BY date`, symbol, start, end, broker)
		if e != nil {
			s.dbError(w, e)
			return true
		}
		if len(series) > 0 {
			status = "available"
		}
		write(w, 200, map[string]any{"dataset": d, "start": start, "end": end, "items": series, "series": []any{}, "ranking": ranking, "mode": "branches", "total": total, "status": status, "scope": "instrument", "source": source, "complete_range": true, "data_version": s.S.CurrentRevision(ctx)})
		return true
	}
	pages := max(1, (total+size-1)/size)
	page = min(page, pages)
	skip := (page - 1) * size
	items := []map[string]any{}
	for _, day := range days {
		if skip >= day.count {
			skip -= day.count
			continue
		}
		raw, e := s.S.BranchRaw(ctx, symbol, day.date)
		if e != nil {
			s.dbError(w, e)
			return true
		}
		for _, row := range raw {
			if broker != "" && provider.S(row, "securities_trader_id") != broker {
				continue
			}
			if skip > 0 {
				skip--
				continue
			}
			row["_date"], row["_revision"], row["_fetched_at"], row["_source"] = day.date, day.revision, day.fetched, day.source
			items = append(items, row)
			if len(items) >= size {
				break
			}
		}
		if len(items) >= size {
			break
		}
	}
	write(w, 200, map[string]any{"items": items, "total": total, "page": page, "page_size": size, "total_pages": pages, "status": status, "dataset": d, "ranking": ranking, "source": source, "complete_range": !partialLevels})
	return true
}
