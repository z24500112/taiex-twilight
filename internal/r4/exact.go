// Package r4 computes the 暮盤 R4 reading of the Taiwan market after each
// close: whether the large-decline (crash) warning is on, whether a rebreak
// warning is in force and whether a price reversal is still being tracked.
//
// The rules are the accepted V17 engine and its R4 presentation, ported
// decision for decision. Prices are compared in whole cents and ratios as
// exact fractions, exactly as the reference does; a value the reference
// leaves unknown stays unknown here and is never read as zero.
package r4

import (
	"fmt"
	"math/big"
	"strconv"
)

// tri is a three-valued truth: unknown, false or true.
type tri int8

const (
	unknown tri = iota
	no
	yes
)

func truth(b bool) tri {
	if b {
		return yes
	}
	return no
}

// all is true when every value is true, false when any is false and unknown
// otherwise.
func all(xs ...tri) tri {
	out := yes
	for _, x := range xs {
		if x == no {
			return no
		}
		if x == unknown {
			out = unknown
		}
	}
	return out
}

// flag reports a known value as 0 or 1 and an unknown one as nil.
func (t tri) flag() *int {
	if t == unknown {
		return nil
	}
	v := 0
	if t == yes {
		v = 1
	}
	return &v
}

func (t tri) boolean() *bool {
	if t == unknown {
		return nil
	}
	v := t == yes
	return &v
}

// decimal is the exact decimal a float64 prints as, the value the reference
// reads with Fraction(str(x)).
func decimal(x float64) *big.Rat {
	r, ok := new(big.Rat).SetString(strconv.FormatFloat(x, 'f', -1, 64))
	if !ok {
		panic(fmt.Sprintf("r4: unreadable number %v", x))
	}
	return r
}

// cents converts a price quoted to at most two decimals into whole cents.
func cents(x float64) (int64, error) {
	r := decimal(x)
	r.Mul(r, big.NewRat(100, 1))
	if !r.IsInt() || !r.Num().IsInt64() {
		return 0, fmt.Errorf("價格必須精確到分：%v", x)
	}
	return r.Num().Int64(), nil
}

// float is the float64 nearest to r, as Python's float(Fraction) gives it.
func float(r *big.Rat) float64 {
	f, _ := r.Float64()
	return f
}

func ratio(a, b *big.Rat) *big.Rat { return new(big.Rat).Quo(a, b) }
func minus(a, b *big.Rat) *big.Rat { return new(big.Rat).Sub(a, b) }

var one = big.NewRat(1, 1)

// change is a/b-1.
func change(a, b *big.Rat) *big.Rat { return minus(ratio(a, b), one) }

func ptr[T any](v T) *T { return &v }
