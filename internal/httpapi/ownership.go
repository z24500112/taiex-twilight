package httpapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"time"
	"twstock/internal/analysis"
)

func (s *Server) ownershipRange(w http.ResponseWriter, r *http.Request, months int) (string, string, bool) {
	end := r.URL.Query().Get("end")
	if end == "" {
		end, _, _ = s.selection(r.Context(), r)
	}
	if !analysis.ValidDate(end) {
		fail(w, 400, "截止日期格式錯誤")
		return "", "", false
	}
	t, _ := time.Parse("2006-01-02", end)
	start := r.URL.Query().Get("start")
	if start == "" {
		start = t.AddDate(0, -months, 0).Format("2006-01-02")
		if months == 12 {
			start = t.AddDate(0, 0, -363).Format("2006-01-02")
		}
	}
	if !analysis.ValidDate(start) || start > end {
		fail(w, 400, "起訖日期格式錯誤")
		return "", "", false
	}
	return start, end, true
}
func (s *Server) ownership(w http.ResponseWriter, r *http.Request) {
	start, end, ok := s.ownershipRange(w, r, 3)
	if !ok {
		return
	}
	symbol := r.PathValue("symbol")
	revision := s.S.CurrentRevision(r.Context())
	s.cached(w, r, fmt.Sprintf("ownership:%s:%s:%s:%d", symbol, start, end, revision), func() (any, error) {
		var kind string
		if e := s.S.DB.QueryRow(r.Context(), "SELECT kind FROM instruments WHERE symbol=$1", symbol).Scan(&kind); e != nil {
			return nil, e
		}
		rows, e := s.S.JSON(r.Context(), `WITH calendar_days AS(SELECT DISTINCT date FROM calendar WHERE is_open AND market IN ('all',(SELECT market FROM instruments WHERE symbol=$1)) AND date<=$3::date
 UNION SELECT date FROM prices WHERE symbol=$1 AND date<=$3::date), bound AS(SELECT min(date) d FROM(SELECT date FROM calendar_days WHERE date<$2::date ORDER BY date DESC LIMIT 20)x),
 dates AS(SELECT date FROM calendar_days WHERE date>=COALESCE((SELECT d FROM bound),$2::date)),
 records AS(SELECT DISTINCT ON(dataset,date) dataset,date,payload,revision FROM (SELECT dataset,date,payload,revision,fetched_at FROM dataset_records WHERE symbol=$1 UNION ALL SELECT 'TaiwanStockShareholding',r.date,p.payload,r.revision,r.fetched_at FROM raw_data r CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.payload)='array' THEN r.payload ELSE '[]'::jsonb END)p(payload) WHERE r.source='finmind' AND r.dataset='shares' AND r.symbol=$1)all_records WHERE dataset IN ('TaiwanStockShareholding','TaiwanStockMarginPurchaseShortSale') AND date BETWEEN COALESCE((SELECT d FROM bound),$2::date) AND $3::date ORDER BY dataset,date,fetched_at DESC,revision DESC)
 SELECT jsonb_build_object('date',d.date,'foreign',(f.payload->>'ForeignInvestmentShares')::numeric/1000,
 'foreign_published_ratio',(f.payload->>'ForeignInvestmentSharesRatio')::numeric/100,'foreign_published_shares',(f.payload->>'NumberOfSharesIssued')::numeric,
 'margin',(m.payload->>'MarginPurchaseTodayBalance')::numeric,'short',(m.payload->>'ShortSaleTodayBalance')::numeric,
 'foreign_net',(i.foreign_buy-i.foreign_sell)/1000.0,'trust_net',(i.trust_buy-i.trust_sell)/1000.0,'dealer_net',(i.dealer_buy-i.dealer_sell)/1000.0,
 'issued',sh.issued,'shares_date',COALESCE(sh.date::text,''),'shares_source',COALESCE(sh.source,''),'revision',greatest(COALESCE(f.revision,0),COALESCE(m.revision,0),COALESCE(i.revision,0),COALESCE(sh.revision,0)))
 FROM dates d LEFT JOIN records f ON f.dataset='TaiwanStockShareholding' AND f.date=d.date LEFT JOIN records m ON m.dataset='TaiwanStockMarginPurchaseShortSale' AND m.date=d.date
 LEFT JOIN institutional i ON i.symbol=$1 AND i.date=d.date LEFT JOIN LATERAL(SELECT * FROM shares WHERE symbol=$1 AND date<=d.date ORDER BY date DESC LIMIT 1)sh ON true ORDER BY d.date`, symbol, start, end)
		if e != nil {
			return nil, e
		}
		b, _ := json.Marshal(rows)
		var days []analysis.OwnershipDay
		if e = json.Unmarshal(b, &days); e != nil {
			return nil, e
		}
		items := []analysis.OwnershipPoint{}
		for _, p := range analysis.DeriveOwnership(days, kind) {
			if p.Date >= start {
				items = append(items, p)
			}
		}
		events, e := s.S.JSON(r.Context(), `SELECT to_jsonb(t) FROM(SELECT dataset,date,payload FROM dataset_records WHERE symbol=$1 AND date BETWEEN $2::date-interval '45 days' AND $3::date AND dataset IN ('TaiwanStockCapitalReductionReferencePrice','TaiwanStockSplitPrice','TaiwanStockDividendResult','TaiwanStockParValueChange') ORDER BY date)t`, symbol, start, end)
		if e != nil {
			return nil, e
		}
		return map[string]any{"items": items, "events": events, "symbol": symbol, "start": start, "end": end, "algorithm": analysis.OwnershipVersion, "data_version": revision, "unit": "張；比例以小數傳輸", "source": "官方持股／信用餘額及整理後法人資料", "note": "持股餘額與買賣超並非相同指標；股數事件可能造成非交易餘額變動。外資含外資自營，自營商合併自行買賣與避險。"}, nil
	})
}
func (s *Server) holders(w http.ResponseWriter, r *http.Request) {
	start, end, ok := s.ownershipRange(w, r, 12)
	if !ok {
		return
	}
	symbol := r.PathValue("symbol")
	revision := s.S.CurrentRevision(r.Context())
	s.cached(w, r, fmt.Sprintf("holders:%s:%s:%s:%d", symbol, start, end, revision), func() (any, error) {
		rows, e := s.S.JSON(r.Context(), `SELECT payload||jsonb_build_object('revision',revision) FROM dataset_records WHERE dataset='TaiwanStockHoldingSharesPer' AND symbol=$1 AND date BETWEEN $2::date-interval '14 days' AND $3::date ORDER BY date,record_key`, symbol, start, end)
		if e != nil {
			return nil, e
		}
		b, _ := json.Marshal(rows)
		var raw []analysis.HolderRow
		if e = json.Unmarshal(b, &raw); e != nil {
			return nil, e
		}
		items := []analysis.HolderWeek{}
		for _, p := range analysis.DeriveHolders(raw) {
			if p.Date >= start {
				items = append(items, p)
			}
		}
		return map[string]any{"items": items, "symbol": symbol, "start": start, "end": end, "algorithm": "tdcc-raw-units-v1", "data_version": revision, "source": "集保持股分級統計", "publication_verified": false, "note": "400張以上採400,001股起；1,000張以上採1,000,001股起。以同週集保總股數為分母，不包含總計或差異調整列；僅供研究，未驗證歷史發布時間。"}, nil
	})
}
