package httpapi

import (
	"fmt"
	"net/http"
	"twstock/internal/provider"
)

// Summary is a full-range view. The paginated raw endpoint remains the evidence
// view; its page size must never determine a chart's history or ranking.
func (s *Server) stockDataSummary(w http.ResponseWriter, r *http.Request, d provider.Dataset, symbol, start, end, broker, from, where string) {
	revision := s.S.CurrentRevision(r.Context())
	key := fmt.Sprintf("stock-summary-v1:%d:%s:%s:%s:%s:%s:%s", revision, d.ID, symbol, start, end, broker, r.URL.Query().Get("held_by"))
	s.cached(w, r, key, func() (any, error) {
		ctx := r.Context()
		args := []any{d.ID, symbol, start, end, broker}
		result := map[string]any{"dataset": d, "start": start, "end": end, "data_version": revision, "scope": "instrument", "items": []any{}, "series": []any{}, "ranking": []any{}, "status": "not_loaded", "source": "正式整理資料", "complete_range": true, "mode": "series"}
		if d.MarketWide {
			result["scope"] = "market"
		}
		if d.ID == "TaiwanStockInstitutionalInvestorsBuySell" {
			rows, e := s.S.JSON(ctx, `WITH days AS (
    SELECT date FROM calendar WHERE is_open AND market IN ('all',(SELECT market FROM instruments WHERE symbol=$1)) AND date BETWEEN $2 AND $3
    UNION SELECT date FROM prices WHERE symbol=$1 AND date BETWEEN $2 AND $3
    UNION SELECT date FROM institutional WHERE symbol=$1 AND date BETWEEN $2 AND $3
   ) SELECT jsonb_build_object('date',d.date,'foreign_buy',i.foreign_buy,'foreign_sell',i.foreign_sell,'trust_buy',i.trust_buy,'trust_sell',i.trust_sell,'dealer_buy',i.dealer_buy,'dealer_sell',i.dealer_sell,
    'foreign',(i.foreign_buy-i.foreign_sell)/1000.0,'trust',(i.trust_buy-i.trust_sell)/1000.0,'dealer',(i.dealer_buy-i.dealer_sell)/1000.0,
    'total',(i.foreign_buy-i.foreign_sell+i.trust_buy-i.trust_sell+i.dealer_buy-i.dealer_sell)/1000.0,'revision',i.revision,'source',i.source)
    FROM days d LEFT JOIN institutional i ON i.symbol=$1 AND i.date=d.date ORDER BY d.date`, symbol, start, end)
			if e != nil {
				return nil, e
			}
			result["series"] = rows
			result["mode"] = "institutions"
			result["unit"] = "張"
			valid := 0
			missing := 0
			for _, row := range rows {
				if row["revision"] != nil {
					valid++
				}
				if row["total"] == nil {
					missing++
				}
				if row["date"] == end {
					result["selected"] = row
				}
			}
			result["total"] = valid
			result["missing_days"] = missing
			result["expected_days"] = len(rows)
			if valid > 0 {
				result["status"] = "available"
			}
			return result, nil
		}
		if d.ID == "TaiwanStockBrokerDailyConcentration" {
			rows, e := s.S.JSON(ctx, `SELECT jsonb_build_object('_date',date,'top_buy_volume',top_buy,'top_sell_volume',top_sell,'net_lots',(top_buy-top_sell)/1000.0,'_revision',revision,'confirmed_no_trades',confirmed_no_trades) FROM effective_broker_daily WHERE symbol=$1 AND date BETWEEN $2 AND $3 ORDER BY date`, symbol, start, end)
			if e != nil {
				return nil, e
			}
			result["items"] = rows
			result["total"] = len(rows)
			result["mode"] = "broker"
			if len(rows) > 0 {
				result["status"] = "available"
			}
			return result, nil
		}
		var total int
		if e := s.S.DB.QueryRow(ctx, "SELECT count(*) FROM "+from+" WHERE "+where, args...).Scan(&total); e != nil {
			return nil, e
		}
		result["total"] = total
		if total > 0 {
			result["status"] = "available"
		}
		if d.ID == "TaiwanStockTradingDailyReport" {
			// Rank branches over all price levels and every requested day. A branch
			// selection narrows the series but not the market-wide ranking for this stock.
			rankArgs := []any{d.ID, symbol, start, end, ""}
			ranks, e := s.S.JSON(ctx, `SELECT jsonb_build_object('id',payload->>'securities_trader_id','name',max(payload->>'securities_trader'),'buy',sum((payload->>'buy')::numeric),'sell',sum((payload->>'sell')::numeric),'net',sum((payload->>'buy')::numeric-(payload->>'sell')::numeric)) FROM `+from+` WHERE `+where+` GROUP BY payload->>'securities_trader_id' ORDER BY sum((payload->>'buy')::numeric-(payload->>'sell')::numeric) DESC,payload->>'securities_trader_id'`, rankArgs...)
			if e != nil {
				return nil, e
			}
			rows, e := s.S.JSON(ctx, `SELECT jsonb_build_object('_date',date,'buy',sum((payload->>'buy')::numeric),'sell',sum((payload->>'sell')::numeric),'net_lots',sum((payload->>'buy')::numeric-(payload->>'sell')::numeric)/1000.0) FROM `+from+` WHERE `+where+` GROUP BY date ORDER BY date`, args...)
			if e != nil {
				return nil, e
			}
			result["ranking"] = ranks
			result["items"] = rows
			result["mode"] = "branches"
			return result, nil
		}
		// Tick/second records are intentionally detail-only here; the existing main
		// intraday chart is their sole chart entry, avoiding multi-million row JSON.
		if d.Group == "分鐘明細" || (d.MarketWide && d.OnDemand) {
			result["mode"] = "detail_only"
			return result, nil
		}
		rows, e := s.S.JSON(ctx, `SELECT payload || jsonb_build_object('_date',date,'_revision',revision,'_fetched_at',fetched_at) FROM `+from+` WHERE `+where+` ORDER BY date,record_key`, args...)
		if e != nil {
			return nil, e
		}
		result["items"] = rows
		return result, nil
	})
}
