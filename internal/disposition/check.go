package disposition

import (
	"context"
	"sort"
	"strings"

	"twstock/internal/store"
)

// CheckResult compares the dispositions the counting rules give with the
// exchanges' announcements over a range: by stock and announcement day.
type CheckResult struct {
	Reset     bool     `json:"reset"`
	Official  int      `json:"official"`
	Predicted int      `json:"predicted"`
	Matched   int      `json:"matched"`
	Missed    []string `json:"missed"` // announced, not given by the rules
	Extra     []string `json:"extra"`  // given by the rules, not announced
}

// streakCondition picks the announcements made by counting: not the
// 督導會報's own nor the convertible bonds' that follow their stock.
func streakCondition(c string) bool {
	return !strings.Contains(c, "公司債") && (strings.Contains(c, "連續") || strings.Contains(c, "最近") || strings.Contains(c, "營業日"))
}

// Check rebuilds the dispositions of from..to from the stored attention
// announcements. With reset, the counted days up to an announced
// disposition are left out after it.
func Check(ctx context.Context, s *store.Store, from, to string, reset bool) (CheckResult, error) {
	out := CheckResult{Reset: reset}
	rows, err := s.DB.Query(ctx, `SELECT date::text FROM calendar WHERE market='all' AND is_open AND date BETWEEN $1::date-interval '60 days' AND $2::date ORDER BY date`, from, to)
	if err != nil {
		return out, err
	}
	var days []string
	index := map[string]int{}
	for rows.Next() {
		var d string
		if err = rows.Scan(&d); err != nil {
			rows.Close()
			return out, err
		}
		index[d] = len(days)
		days = append(days, d)
	}
	rows.Close()
	if len(days) == 0 {
		return out, rows.Err()
	}
	rec, err := loadAll(ctx, s, days, index)
	if err != nil {
		return out, err
	}
	official := map[string]bool{}
	announced := map[string][]int{} // all of a stock's announcements, for the reset
	rows, err = s.DB.Query(ctx, `SELECT d.symbol,d.announced_on::text,d.condition FROM exchange_dispositions d
 JOIN instruments i ON i.symbol=d.symbol AND i.kind IN ('stock','etf')
 WHERE d.announced_on BETWEEN $1::date AND $2::date`, days[0], to)
	if err != nil {
		return out, err
	}
	for rows.Next() {
		var symbol, date, condition string
		if err = rows.Scan(&symbol, &date, &condition); err != nil {
			rows.Close()
			return out, err
		}
		i, ok := index[date]
		if !ok || strings.Contains(condition, "公司債") {
			continue
		}
		announced[symbol] = append(announced[symbol], i)
		if date >= from && streakCondition(condition) {
			official[symbol+" "+date] = true
		}
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return out, err
	}
	traded, err := tradedDays(ctx, s.DB, rec, days, index)
	if err != nil {
		return out, err
	}
	predicted := map[string]bool{}
	for symbol, full := range rec {
		d, at := Compress(full, traded[symbol])
		marks := announced[symbol]
		sort.Ints(marks)
		for i := range full {
			if days[i] < from || !full[i].Counted {
				continue
			}
			start := 0
			if reset {
				for _, m := range marks {
					if m < i {
						start = at[m] + 1
					}
				}
			}
			if len(Triggered(Count(d, at[i], start))) > 0 {
				predicted[symbol+" "+days[i]] = true
			}
		}
	}
	out.Official, out.Predicted = len(official), len(predicted)
	for k := range official {
		if predicted[k] {
			out.Matched++
		} else {
			out.Missed = append(out.Missed, k)
		}
	}
	for k := range predicted {
		if !official[k] {
			out.Extra = append(out.Extra, k)
		}
	}
	sort.Strings(out.Missed)
	sort.Strings(out.Extra)
	return out, nil
}

func loadAll(ctx context.Context, s *store.Store, days []string, index map[string]int) (map[string][]Day, error) {
	out := map[string][]Day{}
	rows, err := s.DB.Query(ctx, `SELECT a.symbol,a.date::text,a.counted,1=ANY(a.clauses),13=ANY(a.clauses)
 FROM exchange_attention a JOIN instruments i ON i.symbol=a.symbol AND i.kind IN ('stock','etf')
 WHERE a.date BETWEEN $1::date AND $2::date`, days[0], days[len(days)-1])
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var symbol, date string
		var counted, first, c13 bool
		if err = rows.Scan(&symbol, &date, &counted, &first, &c13); err != nil {
			return nil, err
		}
		i, ok := index[date]
		if !ok {
			continue
		}
		if out[symbol] == nil {
			out[symbol] = make([]Day, len(days))
		}
		d := &out[symbol][i]
		d.Counted, d.First, d.Clause13 = d.Counted || counted, d.First || first, d.Clause13 || c13
	}
	return out, rows.Err()
}
