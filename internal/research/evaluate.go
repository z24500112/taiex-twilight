package research

import (
	"math"
	"strings"
)

func Value(bars []Bar, i int, o Operand) any {
	if o.Field == "" {
		return o.Value
	}
	original := i
	i -= o.Lag
	if i < 0 || i >= len(bars) {
		return nil
	}
	for j := i + 1; j <= original && j < len(bars); j++ {
		if bars[j].Gap {
			return nil
		}
	}
	key := operandKey(o)
	if o.Aggregate == "" {
		return bars[i].Values[key]
	}
	n := o.Window
	if n < 1 {
		n = 1
	}
	if i < n-1 {
		return nil
	}
	values := []float64{}
	for j := i - n + 1; j <= i; j++ {
		if j > i-n+1 && bars[j].Gap {
			return nil
		}
		v, ok := num(bars[j].Values[key])
		if !ok {
			return nil
		}
		values = append(values, v)
	}
	r := values[0]
	for j, v := range values {
		if o.Aggregate == "sum" || o.Aggregate == "mean" {
			if j == 0 {
				r = 0
			}
			r += v
		} else if o.Aggregate == "min" {
			r = math.Min(r, v)
		} else {
			r = math.Max(r, v)
		}
	}
	if o.Aggregate == "mean" {
		r /= float64(n)
	}
	return r
}
func Evaluate(c Condition, bars []Bar, i int) Explanation {
	x := Explanation{Op: c.Op}
	unknown := func(reason string) Explanation { x.Reason = reason; return x }
	if i < 0 || i >= len(bars) {
		return unknown("計算期間不足")
	}
	switch c.Op {
	case "and", "or", "not":
		known := true
		result := c.Op != "or"
		for _, ch := range c.Children {
			e := Evaluate(ch, bars, i)
			x.Children = append(x.Children, e)
			if e.Result == nil {
				known = false
				continue
			}
			if c.Op == "and" && !*e.Result {
				result = false
			}
			if c.Op == "or" && *e.Result {
				result = true
			}
			if c.Op == "not" {
				result = !*e.Result
			}
		}
		if (c.Op == "and" && !result) || (c.Op == "or" && result) || known {
			x.Result = truth(result)
		} else {
			x.Reason, x.NoBase = "必要欄位缺漏", groupNoBase(c.Op, x.Children)
		}
		return x
	case "consecutive", "count":
		if i < c.Window-1 {
			return unknown("觀察期間不足")
		}
		count := 0
		missing := false
		for j := i - c.Window + 1; j <= i; j++ {
			if j > i-c.Window+1 && bars[j].Gap {
				missing = true
			}
			e := Evaluate(c.Children[0], bars, j)
			x.Children = append(x.Children, e)
			if e.Result == nil {
				missing = true
			} else if *e.Result {
				count++
			}
		}
		if missing {
			x.NoBase = groupNoBase(c.Op, x.Children)
			return unknown("觀察期間含未知值或缺段")
		}
		target := c.Count
		if c.Op == "consecutive" {
			target = c.Window
		}
		x.Left = float64(count)
		x.Right = float64(target)
		x.Result = truth(count >= target)
		return x
	case PineText:
		if c.Text == nil {
			return c.Text.judge(nil)
		}
		return c.Text.judge(bars[i].Texts[c.Text.Script])
	}
	x.LeftInfo = operandInfo(bars, i, c.Left)
	x.RightInfo = operandInfo(bars, i, c.Right)
	x.Left = Value(bars, i, c.Left)
	x.Right = Value(bars, i, c.Right)
	if x.Left == nil || x.Right == nil {
		x.NoBase = (x.Left != nil || operandNoBase(bars, i, c.Left)) && (x.Right != nil || operandNoBase(bars, i, c.Right))
		reasons := []string{}
		if x.Left == nil {
			reasons = append(reasons, operandMissingReason(bars, i, c.Left))
		}
		if x.Right == nil {
			reasons = append(reasons, operandMissingReason(bars, i, c.Right))
		}
		return unknown(strings.Join(reasons, "；"))
	}
	a, an := num(x.Left)
	b, bn := num(x.Right)
	if c.Op == "eq" || c.Op == "neq" {
		equal := false
		switch v := x.Left.(type) {
		case float64:
			if !bn {
				return unknown("單位／型別不相容")
			}
			equal = v == b
		case string:
			w, ok := x.Right.(string)
			if !ok {
				return unknown("型別不相容")
			}
			equal = v == w
		case bool:
			w, ok := x.Right.(bool)
			if !ok {
				return unknown("型別不相容")
			}
			equal = v == w
		}
		if c.Op == "neq" {
			equal = !equal
		}
		x.Result = truth(equal)
		return x
	}
	if !an || !bn {
		return unknown("此比較需要數值")
	}
	var result bool
	switch c.Op {
	case "gt":
		result = a > b
	case "gte":
		result = a >= b
	case "lt":
		result = a < b
	case "lte":
		result = a <= b
	case "between":
		if c.Upper == nil {
			return unknown("缺上限")
		}
		result = a >= b && a <= *c.Upper
	case "cross_up", "cross_down":
		if i < 1 || bars[i].Gap {
			return unknown("前一期缺漏")
		}
		pa, ok := num(Value(bars, i-1, c.Left))
		pb, ok2 := num(Value(bars, i-1, c.Right))
		if !ok || !ok2 {
			x.NoBase = (ok || operandNoBase(bars, i-1, c.Left)) && (ok2 || operandNoBase(bars, i-1, c.Right))
			return unknown("前一期缺漏")
		}
		if c.Op == "cross_up" {
			result = pa <= pb && a > b
		} else {
			result = pa >= pb && a < b
		}
	default:
		return unknown("未知運算")
	}
	x.Result = truth(result)
	return x
}

// operandNoBase: the operand has no value for want of nothing but growths of
// revenue that cannot be worked out (noGrowth).
func operandNoBase(bars []Bar, i int, o Operand) bool {
	if growthFields[o.Field] == 0 {
		return false
	}
	end := i - o.Lag
	start := end
	if o.Aggregate != "" {
		start = end - max(1, o.Window) + 1
	}
	if start < 0 || i >= len(bars) {
		return false
	}
	for j := start; j <= i; j++ {
		if j > start && bars[j].Gap {
			return false
		}
		if _, ok := num(bars[j].Values[o.Field]); j <= end && !ok && bars[j].FieldInfo[o.Field].Reason != growthAbsent {
			return false
		}
	}
	return true
}

// groupNoBase: a group of conditions without a result that has one once those
// without a base (Explanation.NoBase) are taken not to hold: one of them is
// enough for all of a group to hold not to, while one of a group that may each
// make it hold leaves the rest to be known.
func groupNoBase(op string, children []Explanation) bool {
	none := false
	for _, x := range children {
		if x.NoBase {
			none = true
		} else if x.Result == nil && op != "and" && op != "consecutive" {
			return false
		}
	}
	return none
}

// operandKey is the bar value a field operand reads: a period's own for the
// indicators that take one.
func operandKey(o Operand) string {
	if intradayField(o.Field) {
		return intradayKeyOf(o)
	}
	key := o.Field
	if (key == "sma" || key == "ema" || key == "bias" || key == "rsi" || key == "atr" || key == "volume_ratio_pct") && o.Period > 0 {
		key = periodKey(key, o.Period)
	}
	return key
}

// valueKeys adds the bar values c's operands read to out, a held position's
// fields aside.
func valueKeys(c Condition, out map[string]bool) {
	for _, o := range []Operand{c.Left, c.Right} {
		if o.Field == "" {
			continue
		}
		if f, _ := FieldByID(o.Field); f.Position {
			continue
		}
		out[operandKey(o)] = true
	}
	for _, child := range c.Children {
		valueKeys(child, out)
	}
}
