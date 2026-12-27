package httpapi

import (
	"net/http"
)

// 企業行動檢查 (user, 2026-12-27), for administrators: the capital reductions
// that the exchanges' lists left out and the site recorded from the reference
// price and the issued shares, and those where the two disagree
// (internal/shareaction).
func (s *Server) shareActionChecks(w http.ResponseWriter, r *http.Request) {
	items, err := s.S.JSON(r.Context(), `SELECT jsonb_build_object('symbol',c.symbol,'name',i.name,'market',i.market,'date',c.date,'status',c.status,
			'previous_date',c.previous_date,'close',c.close,'reference',c.reference,'counted',c.counted,'issued_before',c.issued_before,'issued_after',c.issued_after,
			'reason',CASE c.reason WHEN 'Making up losses' THEN '彌補虧損' WHEN 'Cash refund' THEN '現金減資' ELSE '' END,'found_at',c.found_at,
			'resolved_at',c.resolved_at,'resolved_by',(SELECT u.display_name FROM users u WHERE u.id=c.resolved_by))
		FROM share_action_checks c JOIN instruments i USING(symbol) ORDER BY c.status='review' DESC,c.date DESC,c.symbol LIMIT 200`)
	if err != nil {
		s.dbError(w, err)
		return
	}
	var stocks, looked int
	var through *string
	if err = s.S.DB.QueryRow(r.Context(), `SELECT count(*),count(d.symbol),max(d.through)::text FROM instruments i LEFT JOIN share_action_scans d USING(symbol)
		WHERE i.kind='stock' AND EXISTS(SELECT 1 FROM dataset_records l WHERE l.symbol=i.symbol AND l.dataset='TaiwanStockPriceLimit')`).Scan(&stocks, &looked, &through); err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"items": items, "stocks": stocks, "looked": looked, "through": through})
}

// shareActionDecide puts a finding aside that an administrator has looked into,
// or takes it back.
func (s *Server) shareActionDecide(w http.ResponseWriter, r *http.Request) {
	from, to := "review", "dismissed"
	switch r.PathValue("action") {
	case "dismiss":
	case "reopen":
		from, to = to, from
	default:
		fail(w, 404, "沒有這個操作")
		return
	}
	tag, err := s.S.DB.Exec(r.Context(), `UPDATE share_action_checks SET status=$4,resolved_at=CASE WHEN $4='dismissed' THEN now() END,
		resolved_by=CASE WHEN $4='dismissed' THEN $5::bigint END WHERE symbol=$1 AND date::text=$2 AND status=$3`, r.PathValue("symbol"), r.PathValue("date"), from, to, user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if tag.RowsAffected() == 0 {
		fail(w, 409, "這一筆的狀態已經改變，請重新整理")
		return
	}
	write(w, 200, map[string]any{"ok": true})
}
