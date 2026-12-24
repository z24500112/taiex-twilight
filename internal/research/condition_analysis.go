package research

import (
	"context"
	"encoding/json"
	"sort"

	"twstock/internal/store"
)

// ConditionAnalysis is what 條件分析 counts a backtest's entries by: each
// comparison of the entry conditions, each AND/OR group of them, and how
// each entry stood to it on its signal day. It is read from the evidence
// saved with every purchase, so a backtest of any age has it, and nothing is
// computed again. The page counts, so that a target or a threshold can be
// changed without asking again.
type ConditionAnalysis struct {
	Terms    []AnalysisTerm    `json:"terms"`
	Groups   []AnalysisGroup   `json:"groups"`
	Operands []AnalysisOperand `json:"operands"`
	Entries  []AnalysisEntry   `json:"entries"`
}

// AnalysisTerm is one comparison: anything that is not an AND or an OR. The
// same comparison in several places is one term.
type AnalysisTerm struct {
	Condition Condition `json:"condition"`
	Sets      []int     `json:"sets"`
}

// AnalysisGroup is a set's whole entry (Root) or an AND or OR inside it;
// Parent is the group it is a branch of, -1 for none.
type AnalysisGroup struct {
	Condition Condition `json:"condition"`
	Set       int       `json:"set"`
	Name      string    `json:"name,omitempty"`
	Root      bool      `json:"root,omitempty"`
	Parent    int       `json:"parent"`
}

// AnalysisOperand is a number the conditions read, whose value every entry
// that read it keeps.
type AnalysisOperand struct {
	Operand Operand `json:"operand"`
}

// AnalysisEntry is a purchase that opened a position: Trip is its place in
// the round trips, Open its place in the open positions, the other -1. Terms
// and Groups have a letter for each: 1 held, 0 did not, ? had data missing,
// - was not judged (it belongs to another set, and reads what this entry's
// set does not).
type AnalysisEntry struct {
	Symbol string     `json:"symbol"`
	Entry  string     `json:"entry"`
	Set    int        `json:"set"`
	Trip   int        `json:"trip"`
	Open   int        `json:"open"`
	Terms  string     `json:"terms"`
	Groups string     `json:"groups"`
	Values []*float64 `json:"values"`
}

const (
	judgedTrue    = '1'
	judgedFalse   = '0'
	judgedMissing = '?'
	notJudged     = '-'
)

// AnalyzeConditions reads the entries of a backtest and how each stood to
// the entry conditions.
func AnalyzeConditions(ctx context.Context, s *store.Store, run int64) (ConditionAnalysis, error) {
	var definition Definition
	var raw []byte
	if err := s.DB.QueryRow(ctx, `SELECT v.definition,COALESCE(b.result->'positions','{}') FROM backtests b
		JOIN strategy_versions v ON v.id=b.version_id WHERE b.id=$1`, run).Scan(&definition, &raw); err != nil {
		return ConditionAnalysis{}, err
	}
	positions := map[string]Position{}
	if err := json.Unmarshal(raw, &positions); err != nil {
		return ConditionAnalysis{}, err
	}
	rows, err := s.DB.Query(ctx, `SELECT trades FROM backtest_steps WHERE run_id=$1 AND jsonb_array_length(trades)>0 ORDER BY step_key`, run)
	if err != nil {
		return ConditionAnalysis{}, err
	}
	defer rows.Close()
	steps := []Step{}
	for rows.Next() {
		var trades []byte
		if err = rows.Scan(&trades); err != nil {
			return ConditionAnalysis{}, err
		}
		var step Step
		if err = json.Unmarshal(trades, &step.Trades); err != nil {
			return ConditionAnalysis{}, err
		}
		steps = append(steps, step)
	}
	if err = rows.Err(); err != nil {
		return ConditionAnalysis{}, err
	}
	return analyzeConditions(definition, steps, positions), nil
}

func analyzeConditions(d Definition, steps []Step, positions map[string]Position) ConditionAnalysis {
	a := ConditionAnalysis{Terms: []AnalysisTerm{}, Groups: []AnalysisGroup{}, Operands: []AnalysisOperand{}, Entries: []AnalysisEntry{}}
	sets := d.ConditionSets()
	terms, groups, operands := map[string]int{}, map[string]bool{}, map[string]int{}
	operand := func(o Operand) {
		if o.Field == "" {
			return
		}
		key := operandID(o)
		if _, ok := operands[key]; !ok {
			operands[key] = len(a.Operands)
			a.Operands = append(a.Operands, AnalysisOperand{o})
		}
	}
	var walk func(c Condition, set, parent int, root bool)
	walk = func(c Condition, set, parent int, root bool) {
		c = plainCondition(c)
		group := c.Op == "and" || c.Op == "or"
		if group || root {
			// A branch written twice is one row; a whole entry always has its own.
			key := conditionID(c)
			if root || !groups[key] {
				groups[key] = true
				g := AnalysisGroup{Condition: c, Set: set, Root: root, Parent: parent}
				if root {
					g.Name = sets[set].Name
				}
				a.Groups = append(a.Groups, g)
				parent = len(a.Groups) - 1
			}
		}
		if group {
			for _, child := range c.Children {
				walk(child, set, parent, false)
			}
			return
		}
		key := conditionID(c)
		k, ok := terms[key]
		if !ok {
			k = len(a.Terms)
			terms[key] = k
			a.Terms = append(a.Terms, AnalysisTerm{Condition: c, Sets: []int{}})
		}
		if n := len(a.Terms[k].Sets); n == 0 || a.Terms[k].Sets[n-1] != set {
			a.Terms[k].Sets = append(a.Terms[k].Sets, set)
		}
		for c.Op == "not" && len(c.Children) == 1 {
			c = c.Children[0]
		}
		if len(c.Children) == 0 {
			operand(c.Left)
			operand(c.Right)
		}
	}
	for k, set := range sets {
		walk(set.Entry, k, -1, true)
	}

	enter := func(buy Trade, trip, open int) {
		e := AnalysisEntry{Symbol: buy.Symbol, Entry: buy.Key, Set: buy.Set, Trip: trip, Open: open, Values: make([]*float64, len(a.Operands))}
		seen := entryEvidence{results: map[string]byte{}, values: map[string]any{}}
		if buy.Set < len(sets) {
			seen.read(sets[buy.Set].Entry, buy.Evidence)
		}
		letters := make([]byte, len(a.Terms))
		for i, t := range a.Terms {
			letters[i] = seen.judge(t.Condition)
		}
		e.Terms = string(letters)
		letters = make([]byte, len(a.Groups))
		for i, g := range a.Groups {
			letters[i] = seen.judge(g.Condition)
		}
		e.Groups = string(letters)
		for key, i := range operands {
			if v, ok := num(seen.values[key]); ok {
				e.Values[i] = ptrf(v)
			}
		}
		a.Entries = append(a.Entries, e)
	}
	// The same pairing as analyzeBacktest's: a sale closes the stock's first
	// purchase, and the adds belong to it.
	open := map[string]Trade{}
	trips := 0
	for _, step := range steps {
		for _, t := range step.Trades {
			if t.Side == "buy" {
				if _, held := open[t.Symbol]; held && t.Add {
					continue
				}
				open[t.Symbol] = t
				continue
			}
			buy, held := open[t.Symbol]
			if !held || t.Profit == nil {
				continue
			}
			delete(open, t.Symbol)
			enter(buy, trips, -1)
			trips++
		}
	}
	// The open positions, in the order the analysis lists them.
	held := make([]string, 0, len(positions))
	for symbol := range positions {
		held = append(held, symbol)
	}
	sort.Slice(held, func(i, j int) bool {
		x, y := positions[held[i]], positions[held[j]]
		return x.EntryKey < y.EntryKey || x.EntryKey == y.EntryKey && held[i] < held[j]
	})
	for i, symbol := range held {
		buy, ok := open[symbol]
		if !ok {
			p := positions[symbol]
			buy = Trade{Symbol: symbol, Key: p.EntryKey, Set: p.Set}
		}
		enter(buy, -1, i)
	}
	return a
}

// plainCondition is c without what does not change its meaning: the editor's
// notes, and a group around a single condition.
func plainCondition(c Condition) Condition {
	c.Shortcut = ""
	if len(c.Children) == 0 {
		return c
	}
	children := make([]Condition, len(c.Children))
	for i, child := range c.Children {
		children[i] = plainCondition(child)
	}
	c.Children = children
	if (c.Op == "and" || c.Op == "or") && len(children) == 1 {
		return children[0]
	}
	return c
}

func conditionID(c Condition) string { raw, _ := json.Marshal(plainCondition(c)); return string(raw) }
func operandID(o Operand) string     { raw, _ := json.Marshal(o); return string(raw) }

// entryEvidence is what an entry's signal recorded: the result of each
// condition of its set, and the value of each operand on the signal's bar.
type entryEvidence struct {
	results map[string]byte
	values  map[string]any
}

func (s entryEvidence) read(c Condition, x Explanation) {
	if x.Op == "" || x.Op != c.Op {
		return // An entry without its evidence was not judged.
	}
	result := byte(judgedMissing)
	if x.Result != nil {
		result = judgedFalse
		if *x.Result {
			result = judgedTrue
		}
	}
	s.results[conditionID(c)] = result
	switch c.Op {
	case "and", "or", "not":
		for i, child := range c.Children {
			if i < len(x.Children) {
				s.read(child, x.Children[i])
			}
		}
	case "consecutive", "count": // Its children are the days of its window.
	default:
		if c.Left.Field != "" && x.Left != nil {
			s.values[operandID(c.Left)] = x.Left
		}
		if c.Right.Field != "" && x.Right != nil {
			s.values[operandID(c.Right)] = x.Right
		}
	}
}

// judge is how the entry stood to c: as recorded, or, for a condition of
// another set, from the values its own set read that day.
func (s entryEvidence) judge(c Condition) byte {
	if r, ok := s.results[conditionID(c)]; ok {
		return r
	}
	switch c.Op {
	case "not":
		if len(c.Children) != 1 {
			return notJudged
		}
		switch r := s.judge(c.Children[0]); r {
		case judgedTrue:
			return judgedFalse
		case judgedFalse:
			return judgedTrue
		default:
			return r
		}
	case "and", "or":
		decides, all := byte(judgedFalse), byte(judgedTrue)
		if c.Op == "or" {
			decides, all = all, decides
		}
		out := all
		for _, child := range c.Children {
			switch r := s.judge(child); {
			case r == decides:
				return decides
			case r == notJudged:
				out = notJudged
			case r == judgedMissing && out != notJudged:
				out = judgedMissing
			}
		}
		return out
	}
	left, ok := num(s.values[operandID(c.Left)])
	if !ok {
		return notJudged
	}
	right, ok := constant(c.Right)
	if !ok {
		if right, ok = num(s.values[operandID(c.Right)]); !ok {
			return notJudged
		}
	}
	holds := false
	switch c.Op {
	case "gt":
		holds = left > right
	case "gte":
		holds = left >= right
	case "lt":
		holds = left < right
	case "lte":
		holds = left <= right
	case "eq":
		holds = left == right
	case "neq":
		holds = left != right
	case "between":
		if c.Upper == nil {
			return notJudged
		}
		holds = left >= right && left <= *c.Upper
	default: // A cross needs the bar before too.
		return notJudged
	}
	if holds {
		return judgedTrue
	}
	return judgedFalse
}

// constant is a number typed into a condition.
func constant(o Operand) (float64, bool) {
	if o.Field != "" {
		return 0, false
	}
	return num(o.Value)
}
