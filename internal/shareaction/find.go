// Package shareaction finds capital reductions that the data provider does not
// have.
//
// The provider reads the lists of the exchanges with the reference price of
// each stock that comes back from a reduction. 8101 was not on TWSE's: its
// trading had been stopped for another reason on 2024-08-22, it took five
// shares for one in the meantime, and it came back on 2024-11-19 at a reference
// price of 9.5 after a close of 1.9 (user, 2026-12-27: 「要修正到程式裡避免以後
// 再發生一樣的問題」). Every reader of the site's prices then has a jump that no
// holder saw.
//
// Three records that the exchange makes for other purposes tell it all the
// same: the last close before the suspension, the reference price of the day it
// trades again, and the daily count of issued shares. Of all stocks from August
// 2021 to December 2026 they agree on one that was missing, 8101.
package shareaction

import (
	"math"
	"slices"
	"time"
)

// Version starts every stock over when what is looked for changes.
const Version = 1

// Bar is a day that a stock traded on.
type Bar struct {
	Date      string
	Close     float64
	Reference float64 // the reference price of the day; 0 when it is unknown
	Limited   bool    // the day had a price limit: a first listing has none
}

// Count is the exchange's count of issued shares from a day on.
type Count struct {
	Date   string
	Issued float64
}

// Finding is a suspension that a stock came back from with fewer shares and
// without a record of why.
type Finding struct {
	Bar
	Previous      Bar
	Counted       string
	Before, After float64
	// Reason is why the shares were reduced, in the provider's words of TWSE, when
	// the reference price follows from it, and is empty when it does not.
	Reason string
}

const (
	Losses = "Making up losses"
	Refund = "Cash refund"
	// suspended is how many days lie between two trading days at least when
	// the shares of a stock are exchanged; the longest holiday has eleven.
	suspended = 5
	// fewer is the largest share of the old count that is a reduction: less is
	// the cancellation of a few shares, which changes no reference price.
	fewer = .97
	// off is how far the reference price is from the last close at least.
	off = .02
)

// Find goes through the days of a stock in order. recorded are the days of its
// known share actions and dividends.
func Find(bars []Bar, counts []Count, recorded []string, par float64) []Finding {
	found := []Finding{}
	for i := 1; i < len(bars); i++ {
		last, bar := bars[i-1], bars[i]
		if days(last.Date, bar.Date) < suspended || last.Close <= 0 || bar.Reference <= 0 || !bar.Limited ||
			math.Abs(bar.Reference/last.Close-1) <= off ||
			slices.ContainsFunc(recorded, func(day string) bool { return day > last.Date && day <= bar.Date }) {
			continue
		}
		finding := Finding{Bar: bar, Previous: last}
		for j := 1; j < len(counts); j++ {
			before, after := counts[j-1].Issued, counts[j].Issued
			// The count may follow the first trading day by one.
			if counts[j].Date <= last.Date || days(bar.Date, counts[j].Date) > 5 || before <= 0 || after <= 0 || after/before > fewer {
				continue
			}
			// Another cancellation may come in the same suspension: the one
			// that gives the reference price counts, or else the largest.
			reason := reasonOf(last.Close, bar.Reference, after/before, par)
			if finding.Counted == "" || finding.Reason == "" && (reason != "" || after/before < finding.After/finding.Before) {
				finding.Counted, finding.Before, finding.After, finding.Reason = counts[j].Date, before, after, reason
			}
		}
		if finding.Counted != "" {
			found = append(found, finding)
		}
	}
	return found
}

// reasonOf is the reduction to the shares kept that gives a reference price: the
// last close, less the par value of the cancelled shares when it is paid back,
// over the shares kept, to a cent.
func reasonOf(last, reference, kept, par float64) string {
	gives := func(price float64) bool { return price > 0 && math.Abs(price-reference) <= .0101 }
	switch {
	case gives(last / kept):
		return Losses
	case par > 0 && gives((last-par*(1-kept))/kept):
		return Refund
	}
	return ""
}

func days(from, to string) int {
	a, errA := time.Parse(time.DateOnly, from)
	b, errB := time.Parse(time.DateOnly, to)
	if errA != nil || errB != nil {
		return 0
	}
	return int(b.Sub(a).Hours() / 24)
}
