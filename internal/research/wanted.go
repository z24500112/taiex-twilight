package research

import "strconv"

// wanted is what a day screened reads of the bars before it: the values of
// the condition's own operands. The day itself has every field, as its result
// shows them; the days before are worked out for these alone. A nil wanted
// wants every field of every bar.
type wanted struct {
	keys map[string]bool
	last int
}

// wantedOf is for one day of a screening, the last of n bars. 盤中價 reads
// the day before as the day itself, and so wants all of it.
func wantedOf(d Definition, n int) *wanted {
	w := &wanted{keys: map[string]bool{}, last: n - 1}
	for id := range NeededFields(d) {
		if f, _ := FieldByID(id); f.Intraday {
			return nil
		}
		w.keys[id] = true
	}
	valueKeys(d.Entry, w.keys)
	valueKeys(Condition{Left: d.Sort}, w.keys)
	// A field of a fixed period goes by the name with the period too.
	for id, n := range map[string]int{"sma": 20, "ema": 20, "bias": 20, "rsi": 14, "atr": 14} {
		if w.keys[id] {
			w.keys[periodKey(id, n)] = true
		}
	}
	return w
}

func (w *wanted) has(i int, id string) bool { return w == nil || i >= w.last || w.keys[id] }

// day is the index of the day screened; every bar is one for a nil wanted.
func (w *wanted) day() int {
	if w == nil {
		return 0
	}
	return w.last
}

// before is whether any of the fields is read of the bars before the day.
func (w *wanted) before(ids ...string) bool {
	if w == nil {
		return true
	}
	for _, id := range ids {
		if w.keys[id] {
			return true
		}
	}
	return false
}

// chips is whether a 籌碼 field of a number of days is read of the bars
// before the day.
func (w *wanted) chips() bool {
	if w == nil {
		return true
	}
	for id := range w.keys {
		if _, ok := chipFieldByID(id); ok {
			return true
		}
	}
	return false
}

// numberedNames are the names of the fields with a number of days in them,
// which a screening asks for some hundred times a day of a stock.
var numberedNames = func() map[string][]string {
	out := map[string][]string{}
	for _, prefix := range []string{"sma_", "ema_", "bias_", "rsi_", "atr_", "volume_ratio_pct_", "m", "ratio", "rank", "foreign_trust_rank", "foreign_trust_capital",
		"foreign_net_lots", "trust_net_lots", "broker_net_lots", "foreign_capital", "trust_capital", "broker_capital"} {
		names := make([]string, 241)
		for n := range names {
			names[n] = prefix + strconv.Itoa(n)
		}
		out[prefix] = names
	}
	return out
}()

func numbered(prefix string, n int) string {
	if names := numberedNames[prefix]; n >= 0 && n < len(names) {
		return names[n]
	}
	return prefix + strconv.Itoa(n)
}
