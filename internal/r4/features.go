package r4

import (
	"fmt"
	"math/big"
)

// riskFeature holds the four 25-point crash conditions of one day and the
// daily values the crash warning reads. Windows count trading days.
type riskFeature struct {
	fx, margin, price, otc tri
	score                  *int
	cash5                  *int64
	aboveMA20              tri
}

func sumRange(c []int64, from, to int) int64 { // [from, to]
	var s int64
	for j := from; j <= to; j++ {
		s += c[j]
	}
	return s
}

func minRange(c []int64, from, to int) int64 { // [from, to)
	m := c[from]
	for j := from + 1; j < to; j++ {
		if c[j] < m {
			m = c[j]
		}
	}
	return m
}

func maxRange(c []int64, from, to int) int64 { // [from, to)
	m := c[from]
	for j := from + 1; j < to; j++ {
		if c[j] > m {
			m = c[j]
		}
	}
	return m
}

// cashSum is the sum of the cash flows of [from, to], or nil if any is missing.
func cashSum(rows []Row, from, to int) *int64 {
	var s int64
	for j := from; j <= to; j++ {
		if rows[j].CashNTD == nil {
			return nil
		}
		s += *rows[j].CashNTD
	}
	return &s
}

func hasOI(r Row) bool { return r.LongOI != nil && r.ShortOI != nil }

var (
	threePercent    = big.NewRat(3, 100)
	minusFivePoints = big.NewRat(-5, 100)
)

// riskFeatures scores foreign futures deterioration, margin density, price
// weakness and TPEx weakness (reference: replay_v2 features, replay_v5).
func riskFeatures(rows []Row, c []int64) ([]riskFeature, error) {
	out := make([]riskFeature, len(rows))
	for i, r := range rows {
		f := &out[i]
		if i >= 64 {
			a, b := sumRange(c, i-59, i), sumRange(c, i-64, i-5)
			f.price = truth(c[i] < minRange(c, i-20, i) || (60*c[i] < a && a < b))
		}
		if i >= 5 && hasOI(r) && hasOI(rows[i-5]) {
			old := rows[i-5]
			gross := *old.LongOI + *old.ShortOI
			if gross <= 0 {
				return nil, fmt.Errorf("%s：五日前外資期貨總多空為零", r.Date)
			}
			delta := *old.LongOI - *old.ShortOI - *r.LongOI + *r.ShortOI
			f.fx = truth(delta*10 >= gross)
		}
		if i >= 20 {
			ret := change(big.NewRat(c[i], 1), big.NewRat(c[i-20], 1))
			old := rows[i-20]
			if r.MarginYi != nil && r.MarketCapYi != nil && old.MarginYi != nil && old.MarketCapYi != nil {
				num := new(big.Rat).Mul(decimal(*r.MarginYi), decimal(*old.MarketCapYi))
				den := new(big.Rat).Mul(decimal(*r.MarketCapYi), decimal(*old.MarginYi))
				density := change(num, den)
				f.margin = truth(ret.Sign() < 0 && density.Cmp(threePercent) >= 0)
			}
			known := true
			for j := i - 20; j <= i; j++ {
				known = known && rows[j].OTC != nil
			}
			if known {
				o := change(decimal(*r.OTC), decimal(*old.OTC))
				relative := minus(o, ret)
				lowest := *rows[i-20].OTC
				for j := i - 19; j < i; j++ {
					if *rows[j].OTC < lowest {
						lowest = *rows[j].OTC
					}
				}
				f.otc = truth(*r.OTC < lowest || (o.Sign() < 0 && relative.Cmp(minusFivePoints) <= 0))
			}
		}
		if f.fx != unknown && f.margin != unknown && f.price != unknown && f.otc != unknown {
			score := 0
			for _, x := range []tri{f.fx, f.margin, f.price, f.otc} {
				if x == yes {
					score += 25
				}
			}
			f.score = &score
		}
		if i >= 4 {
			f.cash5 = cashSum(rows, i-4, i)
		}
		if i >= 19 {
			f.aboveMA20 = truth(20*c[i] > sumRange(c, i-19, i))
		}
	}
	return out, nil
}

// dayFeature holds the price, cash, futures and margin observations of the
// bottom models and of the published evidence (reference: replay_v7
// static_features).
type dayFeature struct {
	aboveMA5, breakPrior3 tri
	cash5                 *int64
	shortDelta5           *int64
	marginDelta5Yi        *float64
	marginDensityReturn5  *float64
}

func dayFeatures(rows []Row, c []int64) []dayFeature {
	out := make([]dayFeature, len(rows))
	for i, r := range rows {
		f := &out[i]
		if i >= 4 {
			f.aboveMA5 = truth(5*c[i] > sumRange(c, i-4, i))
			f.cash5 = cashSum(rows, i-4, i)
		}
		if i >= 3 {
			f.breakPrior3 = truth(c[i] > maxRange(c, i-3, i))
		}
		if i < 5 {
			continue
		}
		old := rows[i-5]
		if hasOI(r) && hasOI(old) && *old.LongOI+*old.ShortOI > 0 {
			f.shortDelta5 = ptr(*r.ShortOI - *old.ShortOI)
		}
		if r.MarginYi != nil && old.MarginYi != nil {
			f.marginDelta5Yi = ptr(float(minus(decimal(*r.MarginYi), decimal(*old.MarginYi))))
		}
		if r.MarginYi != nil && r.MarketCapYi != nil && old.MarginYi != nil && old.MarketCapYi != nil {
			now := ratio(decimal(*r.MarginYi), decimal(*r.MarketCapYi))
			before := ratio(decimal(*old.MarginYi), decimal(*old.MarketCapYi))
			f.marginDensityReturn5 = ptr(float(change(now, before)))
		}
	}
	return out
}
