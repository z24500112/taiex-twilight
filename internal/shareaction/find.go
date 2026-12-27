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
// trades again, and the daily count of issued shares.
//
// Held against the 218 reductions on record from August 2021 to December 2026,
// as if none were: 178 are found with their reason and none with another, 24
// are left to an administrator, and of the 16 that are missed ten are from
// before November 2021, when the site's reference prices begin, and six paid
// back cash at a price near the par value before the exchange counted the
// shares. With the records in place one is found, 8101.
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
	Listing   bool    // the first days of a listing, which have no price limit
	Closed    int     // the days the market was open since the stock last traded
	// Quotes are the reference prices of those days. That of a stock that nobody
	// bought follows its bids from day to day within the price limit; that of one
	// that comes back from a reduction jumps, and may do so before it is bought.
	Quotes []Quote
}

// Quote is the reference price of a day.
type Quote struct {
	Date  string
	Price float64
}

// Count is the exchange's count of issued shares from a day on.
type Count struct {
	Date   string
	Issued float64
}

// Action is what is on record for a day: a cash dividend in TWD a share, or
// something that changes the shares themselves.
type Action struct {
	Date   string
	Cash   float64
	Shares bool
}

// Finding is a suspension that a stock came back from with another price or
// fewer shares, and without a record of why.
type Finding struct {
	Quote         // the day it came back on
	Previous      Bar
	Counted       string // empty when the exchange counts the same shares
	Before, After float64
	// Reason is why the shares were reduced, in the provider's words of TWSE, when
	// the reference price follows from it, and is empty when it does not.
	Reason string
}

const (
	Losses = "Making up losses"
	Refund = "Cash refund"
	// suspended is how many open days a stock misses at least while its shares
	// are exchanged.
	suspended = 3
	// fewer is the largest part of the old count that is a reduction: more is
	// the cancellation of a few shares. The smallest of 218 was .966.
	fewer = .99
	// late is how many days after the first trading day the exchange may still
	// count the old shares, and soon when it is likely the same matter.
	late, soon = 60, 5
	// off is how far a reference price is from the one of the day before that asks
	// for a look when the shares explain nothing: more than a day's limit.
	off = .11
)

// Find goes through the days of a stock in order. par is the par value of its
// shares, or 0 when it is not known.
func Find(bars []Bar, counts []Count, recorded []Action, par float64) []Finding {
	found := []Finding{}
	// What the exchange counts late belongs to the action before, and one count
	// to one suspension.
	used := map[int]bool{}
	for j := range counts {
		used[j] = slices.ContainsFunc(recorded, func(a Action) bool {
			gap := days(a.Date, counts[j].Date)
			return a.Shares && counts[j].Date >= a.Date && gap <= late
		})
	}
	for i := 1; i < len(bars); i++ {
		last, bar := bars[i-1], bars[i]
		if bar.Closed < suspended || last.Close <= 0 || bar.Reference <= 0 || bar.Listing {
			continue
		}
		cash, known := 0.0, false
		for _, action := range recorded {
			if action.Date > last.Date && action.Date <= bar.Date {
				cash, known = cash+action.Cash, known || action.Shares
			}
		}
		if known {
			continue
		}
		// It came back on the day of the jump, or else on the one it was bought.
		quotes := append(slices.Clone(bar.Quotes), Quote{bar.Date, bar.Reference})
		close := last.Close - cash
		finding, jumped := Finding{Quote: quotes[len(quotes)-1], Previous: last}, false
		for before, k := close, 0; k < len(quotes) && !jumped; k++ {
			if jumped = math.Abs(quotes[k].Price/before-1) > off; jumped {
				finding.Quote = quotes[k]
			}
			before = quotes[k].Price
		}
		for j := 1; j < len(counts); j++ {
			before, after := counts[j-1].Issued, counts[j].Issued
			if used[j] || counts[j].Date <= last.Date || days(bar.Date, counts[j].Date) > late || before <= 0 || after <= 0 || after/before > fewer {
				continue
			}
			// Another cancellation may come in the same suspension: the one
			// that gives the reference price counts, or else the largest.
			reason := ""
			for k := 0; k < len(quotes) && reason == ""; k++ {
				// Until the shares are exchanged the reference price is the close.
				if math.Abs(quotes[k].Price-last.Close) < .005 {
					continue
				}
				if reason = reasonOf(close, quotes[k].Price, after/before, par); reason != "" && finding.Reason == "" {
					finding.Quote = quotes[k]
				}
			}
			if reason == "" && days(bar.Date, counts[j].Date) > soon {
				continue
			}
			if finding.Counted == "" || finding.Reason == "" && (reason != "" || after/before < finding.After/finding.Before) {
				finding.Counted, finding.Before, finding.After, finding.Reason = counts[j].Date, before, after, reason
				if reason != "" {
					used[j] = true
				}
			}
		}
		moved := math.Abs(finding.Price/close - 1)
		// A jump that is gone when it trades again was a mistake (1435, June 2026).
		stayed := math.Abs(bar.Reference/close-1) > .05
		if finding.Reason != "" || finding.Counted != "" && moved > .02 || jumped && moved > off && stayed {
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
