// Package pinenotify runs the Pine script notifications: after each day's
// import a member's v6 indicator is calculated on every stock of a scope, the
// texts it draws on the latest daily bar are compared with the phrases the
// member ticked, and the stocks that show one are mailed as a workbook.
//
// The calculation is the Pine Screener's (internal/pinescreen): the stock
// page's Pine engine in Node, reading the site's own data as the owner.
package pinenotify

import (
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	"twstock/internal/research"
)

const (
	// Timeframe is the chart a notification calculates: the daily bars.
	Timeframe = "1D"
	// MaxRules is how many notifications a member may keep, MaxEnabled how
	// many may be switched on: each one calculates the whole scope every day.
	MaxRules   = 20
	MaxEnabled = 3
	// MaxMarkers is how many phrases one notification may watch.
	MaxMarkers = 200
	// TrialStocks is a trial's default number of stocks, MaxTrial its most.
	TrialStocks = 20
	MaxTrial    = 50
	// DefaultBars is what TradingView's Pine Screener calculates per symbol.
	DefaultBars = 500
	// StockSeconds is how long a script may take on one stock. The stock page
	// allows a chart 120 seconds; here several stocks are calculated side by
	// side and each runs slower, and a stock with months of minute candles
	// took 89 seconds alone and over 120 beside seven others.
	StockSeconds = 360
)

// Universe is the stocks a notification runs on, chosen as a screening's
// scope is: markets, named symbols, ETF, watch groups and capital tiers.
type Universe struct {
	Markets       []string `json:"markets"`
	Symbols       []string `json:"symbols"`
	IncludeETF    bool     `json:"include_etf"`
	WatchOnly     bool     `json:"watch_only"`
	WatchGroupIDs []int64  `json:"watch_group_ids,omitempty"`
	CapitalTiers  []string `json:"capital_tiers,omitempty"`
}

// Definition is the scope as research.ScreenUniverse resolves it.
func (u Universe) Definition() research.ScreenDefinition {
	symbols := u.Symbols
	if symbols == nil {
		symbols = []string{}
	}
	return research.ScreenDefinition{Markets: u.Markets, Symbols: symbols, IncludeETF: u.IncludeETF,
		WatchOnly: u.WatchOnly, WatchGroupIDs: u.WatchGroupIDs, CapitalTiers: u.CapitalTiers}
}

// Validate applies the screening page's rules for a scope.
func (u Universe) Validate() error {
	d := u.Definition()
	// A screening with an indicator checks its scope and not a rule condition,
	// which a notification does not have either.
	d.Pine = &research.PineScreen{ScriptID: 1, Timeframe: Timeframe, Bars: DefaultBars}
	return d.Validate()
}

var (
	versionSix   = regexp.MustCompile(`(?m)^\s*//\s*@version\s*=\s*6\s*$`)
	notIndicator = regexp.MustCompile(`(?m)^\s*(?:strategy|library)\s*\(`)
)

// CheckSource accepts what the Pine Screener accepts: a v6 indicator.
func CheckSource(source string) error {
	switch {
	case strings.TrimSpace(source) == "":
		return fmt.Errorf("請貼上 Pine Script 原始碼")
	case len(source) > 1<<20:
		return fmt.Errorf("腳本超過 1 MB")
	case !versionSix.MatchString(source):
		return fmt.Errorf("Pine 腳本通知只接受 //@version=6 的指標")
	case notIndicator.MatchString(source):
		return fmt.Errorf("Pine 腳本通知只接受指標，不接受策略與函式庫")
	}
	return nil
}

// CleanMarkers trims the phrases a member chose and drops repeats.
func CleanMarkers(markers []string) ([]string, error) {
	out, seen := []string{}, map[string]bool{}
	for _, marker := range markers {
		marker = strings.TrimSpace(marker)
		if marker == "" || seen[marker] {
			continue
		}
		if utf8.RuneCountInString(marker) > 100 || strings.ContainsAny(marker, "\r\n") {
			return nil, fmt.Errorf("標記文字須為單行，最多 100 個字")
		}
		seen[marker] = true
		out = append(out, marker)
	}
	if len(out) > MaxMarkers {
		return nil, fmt.Errorf("最多勾選 %d 個標記文字", MaxMarkers)
	}
	return out, nil
}
