package research

import "testing"

// The market list's columns are screening fields: a renamed field would leave
// the columns empty without an error.
func TestMarketColumnsAreScreeningFields(t *testing.T) {
	units := map[string]string{"foreign_whole_capital5": "小數比例", "large_holder_change400": "百分點", "large_holder_change1000": "百分點"}
	if len(MarketColumnFields) != len(units) {
		t.Fatalf("columns %v", MarketColumnFields)
	}
	for _, id := range MarketColumnFields {
		field, ok := FieldByID(id)
		if !ok || field.Unit != units[id] {
			t.Fatalf("%s: %+v %v", id, field, ok)
		}
	}
}
