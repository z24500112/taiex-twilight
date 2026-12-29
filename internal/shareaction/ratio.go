package shareaction

import "math"

// SplitRatio is the share ratio of a split or a change of par value, read off
// the exchange's prices before and after it: 0050's 188.65 and 47.16 of
// 2025-06-18 are 4 for 1. The price after is the one before over the ratio,
// to a cent, and exactly one ratio of small numbers must give it, as for all
// 35 events of 2021-10-18 to 2026-12-08; 6531 on the first of these days and
// 0053 on the last had no notice. It is 0 when the prices do not tell.
func SplitRatio(before, after float64) (numerator, denominator int) {
	if !(before > 0 && after > 0) {
		return 0, 0
	}
	const cent, most = .0101, 2000
	try := func(n, d int) bool {
		if math.Abs(before*float64(d)/float64(n)-after) > cent {
			return true
		}
		if numerator > 0 {
			return false
		}
		numerator, denominator = n, d
		return true
	}
	for _, small := range []int{1, 2} {
		for large := small + 1; large <= most; large += small {
			if !try(large, small) || !try(small, large) {
				return 0, 0
			}
		}
	}
	return numerator, denominator
}
