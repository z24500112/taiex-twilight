package research

import (
	"context"

	"twstock/internal/store"
)

// MarketColumnFields are the market list's foreign and large-holder columns:
// the foreign investors' five-day net buying as a share of the capital (whole
// lots, a fraction) and the weekly change of the holders of 400 and 1,000 lots
// or more (percentage points).
var MarketColumnFields = []string{wholeChipID("foreign", 5, true), "large_holder_change400", "large_holder_change1000"}

// MarketColumns reads those fields for one stock on the list's date as the
// screening engine does, so the list shows the values a screening judges.
// A field without data on that date is nil.
func MarketColumns(ctx context.Context, s *store.Store, inst Instrument, date string) (map[string]any, error) {
	children := make([]Condition, len(MarketColumnFields))
	for i, id := range MarketColumnFields {
		children[i] = Condition{Op: "gt", Left: Operand{Field: id}, Right: Operand{Value: 0.0}}
	}
	input, err := LoadScreen(ctx, s, Definition{Type: "daily", Entry: Condition{Op: "and", Children: children}}, inst, date)
	if err != nil {
		return nil, err
	}
	out := map[string]any{}
	for _, id := range MarketColumnFields {
		out[id] = nil
	}
	for i := len(input.Daily) - 1; i >= 0; i-- {
		if b := input.Daily[i]; b.Date == date {
			for _, id := range MarketColumnFields {
				out[id] = b.Values[id]
			}
			break
		}
	}
	return out, nil
}
