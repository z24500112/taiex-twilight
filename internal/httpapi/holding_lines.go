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
	s.cached(w, r, fmt.Sprintf("holding-lines:%s:%s:%s:%d", symbol, start, end, revision), func() (any, error) {
		ctx := r.Context()
		days, kind, err := s.ownershipDays(ctx, symbol, start, end)
		if err != nil {
			return nil, err
		}
		split := map[string][2]*float64{}
		rows, err := s.S.DB.Query(ctx, `SELECT date::text,
 sum((payload->>'buy')::float8-(payload->>'sell')::float8) FILTER(WHERE payload->>'name'='Dealer_self'),
 sum((payload->>'buy')::float8-(payload->>'sell')::float8) FILTER(WHERE payload->>'name'='Dealer_Hedging')
 FROM dataset_records WHERE dataset='TaiwanStockInstitutionalInvestorsBuySell' AND symbol=$1 AND date BETWEEN $2::date AND $3::date
 GROUP BY date`, symbol, start, end)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var date string
			var self, hedge *float64
			if err = rows.Scan(&date, &self, &hedge); err != nil {
				rows.Close()
				return nil, err
			}
			split[date] = [2]*float64{self, hedge}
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
				Issued: d.Issued, AppIssued: d.AppIssued, DealerSelf: split[d.Date][0], DealerHedge: split[d.Date][1]}
			if d.DealerNet != nil {
				v := *d.DealerNet * 1000
				line.DealerNet = &v
			}
			items = append(items, line)
		}
		return map[string]any{"items": items, "symbol": symbol, "kind": kind, "start": start, "end": end,
			"algorithm": analysis.OwnershipVersion, "data_version": revision,
			"unit": "庫存為張；自營商買賣超為股；外資比例為交易所公布的持股比例（小數）"}, nil
	})
}
