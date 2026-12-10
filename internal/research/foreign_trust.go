package research

import (
	"context"
	"fmt"

	"twstock/internal/foreigntrust"
	"twstock/internal/store"
)

// ForeignTrustID names the field of a period: its share of the capital, or
// with rank its place in the market.
func ForeignTrustID(period int, rank bool) string {
	if rank {
		return fmt.Sprintf("foreign_trust_rank%d", period)
	}
	return fmt.Sprintf("foreign_trust_capital%d", period)
}

func foreignTrustField(id string) (period int, rank, ok bool) {
	for _, n := range foreigntrust.Periods {
		for _, rank := range []bool{false, true} {
			if id == ForeignTrustID(n, rank) {
				return n, rank, true
			}
		}
	}
	return 0, false, false
}

func needsForeignTrust(d Definition) bool {
	for id := range NeededFields(d) {
		if _, _, ok := foreignTrustField(id); ok {
			return true
		}
	}
	return false
}

// applyForeignTrustFields sets the eight fields of every bar from the stored
// rows; a bar without a value carries the reason.
func applyForeignTrustFields(ctx context.Context, s *store.Store, bars []Bar, inst Instrument) error {
	if len(bars) == 0 {
		return nil
	}
	rows, err := s.JSON(ctx, `SELECT to_jsonb(r) FROM foreign_trust_ranks r WHERE symbol=$1 AND date BETWEEN $2::date AND $3::date`, inst.Symbol, bars[0].Date, bars[len(bars)-1].Date)
	if err != nil {
		return err
	}
	byDate := make(map[string]map[string]any, len(rows))
	for _, r := range rows {
		byDate[text(r["date"])] = r
	}
	for i := range bars {
		b := &bars[i]
		if b.FieldInfo == nil {
			b.FieldInfo = map[string]ChipFieldInfo{}
		}
		row := byDate[b.Date]
		for _, n := range foreigntrust.Periods {
			info := ChipFieldInfo{Date: b.Date, Period: n, Status: "complete", MissingDates: []string{}, Sources: []string{"institutional", "shares"}, Algorithm: foreigntrust.Algorithm, Rounding: "daily_lots"}
			ratio, hasRatio := num(row[fmt.Sprintf("ratio%d", n)])
			place, hasRank := num(row[fmt.Sprintf("rank%d", n)])
			switch {
			case inst.Kind != "stock":
				info.Status, info.Reason = "not_applicable", chipReason("not_applicable", nil)
			case hasRatio && hasRank:
				if issued, ok := num(row["issued"]); ok {
					info.Issued = &issued
				}
			case b.Date < foreigntrust.First:
				info.Status, info.Reason = "missing_data", "外投本比自 "+foreigntrust.First+" 起提供"
			case row != nil:
				info.Status, info.Reason = "missing_data", fmt.Sprintf("近%d個交易日尚有日期缺少完整的法人買賣資料", n)
			default:
				info.Status, info.Reason = "missing_data", "這一天尚無完整的法人買賣資料，或該股當日未在上市、上櫃交易"
			}
			for _, rank := range []bool{false, true} {
				id := ForeignTrustID(n, rank)
				b.Values[id] = nil
				if info.Status == "complete" {
					b.Values[id] = ratio
					if rank {
						b.Values[id] = place
					}
				}
				b.FieldInfo[id] = info
			}
		}
	}
	return nil
}
