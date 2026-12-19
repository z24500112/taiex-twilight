package httpapi

import (
	"fmt"
	"net/http"

	"twstock/internal/analysis"
)

// holdingLine is one business day of the daily K's 庫存 lines: the foreign
// investors' holdings as the exchange publishes them, the investment
// trusts' and dealers' as the holdings table estimates them (lots), and the
// dealers' day split into their own trading and hedging (shares).
type holdingLine struct {
	Date         string   `json:"date"`
	Foreign      *float64 `json:"foreign"`
	ForeignRatio *float64 `json:"foreign_ratio"`
	Trust        *float64 `json:"trust"`
	Dealer       *float64 `json:"dealer"`
	Issued       *float64 `json:"issued"`
	AppIssued    *float64 `json:"app_issued"`
	DealerNet    *float64 `json:"dealer_net"`
	DealerSelf   *float64 `json:"dealer_self"`
	DealerHedge  *float64 `json:"dealer_hedge"`
	// The dealers' day in whole lots, as 籌碼K線 counts it: the day's buys
	// and sells each floored to whole lots, then netted (shares).
	DealerNetLots   *float64 `json:"dealer_net_lots"`
	DealerSelfLots  *float64 `json:"dealer_self_lots"`
	DealerHedgeLots *float64 `json:"dealer_hedge_lots"`
}

// holdingLines serves the 外資／投信／自營商 庫存 lines of the daily K over a
// range (the past year by default), from the same figures and estimates as
// the holdings table (ownershipDays).
func (s *Server) holdingLines(w http.ResponseWriter, r *http.Request) {
	start, end, ok := s.ownershipRange(w, r, 12)
	if !ok {
		return
	}
	symbol := r.PathValue("symbol")
	revision := s.S.CurrentRevision(r.Context())
	s.cached(w, r, fmt.Sprintf("holding-lines-v2:%s:%s:%s:%d", symbol, start, end, revision), func() (any, error) {
		ctx := r.Context()
		days, kind, err := s.ownershipDays(ctx, symbol, start, end)
		if err != nil {
			return nil, err
		}
		split := map[string][4]*float64{}
		rows, err := s.S.DB.Query(ctx, `SELECT date::text,
 sum((payload->>'buy')::float8-(payload->>'sell')::float8) FILTER(WHERE payload->>'name'='Dealer_self'),
 sum((payload->>'buy')::float8-(payload->>'sell')::float8) FILTER(WHERE payload->>'name'='Dealer_Hedging'),
 sum(floor((payload->>'buy')::float8/1000)-floor((payload->>'sell')::float8/1000)) FILTER(WHERE payload->>'name'='Dealer_self')*1000,
 sum(floor((payload->>'buy')::float8/1000)-floor((payload->>'sell')::float8/1000)) FILTER(WHERE payload->>'name'='Dealer_Hedging')*1000
 FROM dataset_records WHERE dataset='TaiwanStockInstitutionalInvestorsBuySell' AND symbol=$1 AND date BETWEEN $2::date AND $3::date
 GROUP BY date`, symbol, start, end)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var date string
			var self, hedge, selfLots, hedgeLots *float64
			if err = rows.Scan(&date, &self, &hedge, &selfLots, &hedgeLots); err != nil {
				rows.Close()
				return nil, err
			}
			split[date] = [4]*float64{self, hedge, selfLots, hedgeLots}
		}
		rows.Close()
		if err = rows.Err(); err != nil {
			return nil, err
		}
		dealerLots := map[string]float64{}
		rows, err = s.S.DB.Query(ctx, `SELECT date::text,((floor(dealer_buy/1000.0)-floor(dealer_sell/1000.0))*1000)::float8 FROM institutional
 WHERE symbol=$1 AND date BETWEEN $2::date AND $3::date AND dealer_buy IS NOT NULL AND dealer_sell IS NOT NULL`, symbol, start, end)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var date string
			var lots float64
			if err = rows.Scan(&date, &lots); err != nil {
				rows.Close()
				return nil, err
			}
			dealerLots[date] = lots
		}
		rows.Close()
		if err = rows.Err(); err != nil {
			return nil, err
		}
		items := []holdingLine{}
		for _, d := range days {
			if d.Date < start {
				continue
			}
			line := holdingLine{Date: d.Date, Foreign: d.Foreign, ForeignRatio: d.ForeignPublishedRatio, Trust: d.TrustHold, Dealer: d.DealerHold,
				Issued: d.Issued, AppIssued: d.AppIssued, DealerSelf: split[d.Date][0], DealerHedge: split[d.Date][1],
				DealerSelfLots: split[d.Date][2], DealerHedgeLots: split[d.Date][3]}
			if d.DealerNet != nil {
				v := *d.DealerNet * 1000
				line.DealerNet = &v
			}
			if v, ok := dealerLots[d.Date]; ok {
				line.DealerNetLots = &v
			}
			items = append(items, line)
		}
		return map[string]any{"items": items, "symbol": symbol, "kind": kind, "start": start, "end": end,
			"algorithm": analysis.OwnershipVersion, "data_version": revision,
			"unit": "庫存為張；自營商買賣超為股，_lots 為買進、賣出各自捨去不足一張後的淨額；外資比例為交易所公布的持股比例（小數）"}, nil
	})
}
