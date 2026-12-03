package httpapi

import (
	_ "embed"
	"encoding/json"
)

// These are source lines from the same published filing and column as the
// balance in pine_half_year_balances.json. A later comparative is a revision.
//
//go:embed pine_half_year_accounts.json
var pineFHAccountDocuments []byte

type pineFHAccountFiling struct {
	Ticker, Document, SHA256, Period string
	Lines                            map[string]int64
	PreferredStock                   int64            `json:"preferred_stock"`
	OtherEquityLines                 []string         `json:"other_equity_lines"`
	CapitalUpdate                    bool             `json:"capital_update"`
	PensionReportedSeparately        bool             `json:"pension_reported_separately"`
	TaxAssetOffsets                  map[string]int64 `json:"tax_asset_offsets"`
}

type pineFHAccountPeriod struct {
	Period      string  `json:"period"`
	HistoryDate string  `json:"history_date"`
	FiledAt     string  `json:"filed_at"`
	Amount      float64 `json:"account_amount"`
}

type pineFHAccountBalance struct {
	Document, SHA256, Period string
	HistoryDate              string `json:"history_date"`
	FiledAt                  string `json:"filed_at"`
	Equity, Minority         int64
	CurrentLiabilities       int64 `json:"current_liabilities"`
	GrossTax                 int64 `json:"noncurrent_tax_liability_gross"`
	NetTax                   int64 `json:"noncurrent_tax_liability_net"`
	DebtOption               int64 `json:"conversion_option_in_debt"`
}

func (f pineFHAccountFiling) amounts(b pineFHAccountBalance) map[string]float64 {
	lines := f.Lines
	// Zero is a reported amount. An absent source line must not create a
	// spurious zero-valued financial event for an archived filing.
	for _, code := range append([]string{"2410", "2420", "2810", "2860", "2880", "2XXX", "3110", "3211", "3350", "3510"}, f.OtherEquityLines...) {
		if _, ok := lines[code]; !ok {
			panic("missing account " + code + " in " + f.Document + " " + f.Period)
		}
	}
	millions := func(thousands int64) float64 { return float64(thousands) / 1000 }
	twd := func(thousands int64) float64 { return millions(thousands) * 1e6 }
	parent := b.Equity - b.Minority - b.DebtOption
	debt := lines["2410"] + lines["2420"] + b.DebtOption
	liabilities := lines["2XXX"] + b.GrossTax - b.NetTax + b.DebtOption
	other := lines["2880"]
	if !f.PensionReportedSeparately {
		other += lines["2810"]
	}
	tax := lines["2860"]
	if b.GrossTax != 0 {
		tax = b.GrossTax
	}
	for _, offset := range f.TaxAssetOffsets {
		tax += offset
		other -= offset
	}
	paid := lines["3110"] + lines["3211"] + lines["3510"]
	var otherEquity int64
	for _, code := range f.OtherEquityLines {
		otherEquity += lines[code]
	}
	if len(f.OtherEquityLines) == 0 {
		otherEquity = parent - f.PreferredStock - paid - lines["3350"]
	}
	values := map[string]float64{
		"SHRHLDRS_EQUITY":                   twd(parent),
		"COMMON_EQUITY_TOTAL":               twd(parent - f.PreferredStock),
		"PREFERRED_STOCK_CARRYING_VALUE":    twd(f.PreferredStock),
		"OTHER_COMMON_EQUITY":               twd(otherEquity),
		"LONG_TERM_DEBT":                    twd(debt),
		"LONG_TERM_DEBT_EXCL_CAPITAL_LEASE": twd(debt), // The two filed lines are bonds and bank loans.
		"OTHER_LIABILITIES_TOTAL":           twd(other),
		"DEFERRED_TAX_LIABILITIES":          twd(tax),
		"TOTAL_LIABILITIES":                 twd(liabilities),
		"TOTAL_NON_CURRENT_LIABILITIES":     (millions(liabilities) - millions(b.CurrentLiabilities)) * 1e6,
	}
	// Some fiscal closes update debt and equity without publishing another
	// ordinary-capital observation. Both Pine gap modes use this sparse series.
	if f.CapitalUpdate {
		values["COMMON_STOCK_PAR"] = twd(lines["3110"])
		values["ADDITIONAL_PAID_IN_CAPITAL"] = twd(lines["3211"])
		values["PAID_IN_CAPITAL"] = (millions(lines["3110"]) + millions(lines["3211"]) + millions(lines["3510"])) * 1e6
		values["RETAINED_EARNINGS"] = twd(lines["3350"])
		values["TREASURY_STOCK_COMMON"] = twd(lines["3510"])
	}
	return values
}

var pineFHAccounts = func() map[[2]string]json.RawMessage {
	var source struct{ Filings []pineFHAccountFiling }
	if err := json.Unmarshal(pineFHAccountDocuments, &source); err != nil {
		panic(err)
	}
	balances := make(map[[3]string]pineFHAccountBalance)
	for ticker, raw := range pineHalfYearFilings {
		var filings []pineFHAccountBalance
		if err := json.Unmarshal(raw, &filings); err != nil {
			panic(err)
		}
		for _, b := range filings {
			balances[[3]string{ticker, b.Document, b.Period}] = b
		}
	}
	byField := make(map[[2]string][]pineFHAccountPeriod)
	for _, f := range source.Filings {
		b, ok := balances[[3]string{f.Ticker, f.Document, f.Period}]
		if !ok || f.SHA256 != b.SHA256 {
			panic("unmatched half-year filing: " + f.Document + " " + f.Period)
		}
		for field, amount := range f.amounts(b) {
			key := [2]string{f.Ticker, field}
			byField[key] = append(byField[key], pineFHAccountPeriod{b.Period, b.HistoryDate, b.FiledAt, amount})
		}
	}
	feeds := make(map[[2]string]json.RawMessage)
	for key, rows := range byField {
		raw, err := json.Marshal(rows)
		if err != nil {
			panic(err)
		}
		feeds[key] = raw
	}
	return feeds
}()
