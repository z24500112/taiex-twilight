package r4

import (
	"fmt"
	"math"
	"time"
)

// Row is one trading day of model inputs. History before the cash, futures
// and margin series began keeps those fields nil; a day the site publishes
// must have all of them.
type Row struct {
	Date  string  `json:"date"`
	Open  float64 `json:"open"`
	High  float64 `json:"high"`
	Low   float64 `json:"low"`
	Close float64 `json:"close"`
	// Foreign investors' gross long and short open interest in TX futures, contracts.
	LongOI  *int64 `json:"longOI"`
	ShortOI *int64 `json:"shortOI"`
	// Foreign investors' (excluding foreign dealers) net buying of listed stocks, NTD.
	CashNTD *int64 `json:"cashStrictNTD"`
	// Listed margin purchase balance and listed market capitalisation, NTD 100 million.
	MarginYi    *float64 `json:"marginYi"`
	MarketCapYi *float64 `json:"marketCapYi"`
	// TPEx index close.
	OTC *float64 `json:"otc"`
	// Note is a data-quality remark shown with the day's reading.
	Note string `json:"note,omitempty"`
}

// Fields lists the model inputs a published day must carry, by JSON name.
var Fields = []string{"open", "high", "low", "close", "longOI", "shortOI", "cashStrictNTD", "marginYi", "marketCapYi", "otc"}

// Missing lists the model inputs the row lacks.
func (r Row) Missing() []string {
	var out []string
	add := func(name string, ok bool) {
		if !ok {
			out = append(out, name)
		}
	}
	add("longOI", r.LongOI != nil)
	add("shortOI", r.ShortOI != nil)
	add("cashStrictNTD", r.CashNTD != nil)
	add("marginYi", r.MarginYi != nil)
	add("marketCapYi", r.MarketCapYi != nil)
	add("otc", r.OTC != nil)
	return out
}

func finite(x float64) bool { return !math.IsNaN(x) && !math.IsInf(x, 0) }

// Validate checks a chronological input series the way the reference does
// before it calculates: unique ascending dates, consistent positive prices
// quoted in cents, whole non-negative open interest and positive margin,
// market cap and TPEx values where present.
func Validate(rows []Row) error {
	if len(rows) == 0 {
		return fmt.Errorf("沒有輸入資料")
	}
	previous := ""
	for i, r := range rows {
		if _, e := time.Parse("2006-01-02", r.Date); e != nil {
			return fmt.Errorf("第%d筆日期無效：%q", i+1, r.Date)
		}
		if r.Date <= previous {
			return fmt.Errorf("%s：交易日期須唯一且遞增", r.Date)
		}
		previous = r.Date
		for _, v := range []float64{r.Open, r.High, r.Low, r.Close} {
			if !finite(v) || v <= 0 {
				return fmt.Errorf("%s：開高低收須為正有限數字", r.Date)
			}
			if _, e := cents(v); e != nil {
				return fmt.Errorf("%s：%v", r.Date, e)
			}
		}
		if !(r.Low <= math.Min(r.Open, r.Close) && math.Max(r.Open, r.Close) <= r.High) {
			return fmt.Errorf("%s：開高低收順序不合理", r.Date)
		}
		for _, v := range []*int64{r.LongOI, r.ShortOI} {
			if v != nil && *v < 0 {
				return fmt.Errorf("%s：未平倉口數須為非負整數", r.Date)
			}
		}
		for _, v := range []*float64{r.MarginYi, r.MarketCapYi, r.OTC} {
			if v != nil && (!finite(*v) || *v <= 0) {
				return fmt.Errorf("%s：融資、市值、櫃買須為正有限數字", r.Date)
			}
		}
	}
	return nil
}
