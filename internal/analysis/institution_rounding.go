package analysis

import "math"

const InstitutionLotVersion = "institution-daily-buy-sell-floor-v1"

// Chart comparison only. Research and the SOP continue to use unrounded shares.
// Foreign buy/sell already include the foreign dealer category; floor each
// consolidated daily side independently, never floor the net or whole window.
func InstitutionDisplayDays(days []ChipDay, foreign, trust bool) []ChipDay {
	out := append([]ChipDay(nil), days...)
	for i := range out {
		if foreign {
			out[i].Foreign = dailyWholeLotNet(out[i].ForeignBuy, out[i].ForeignSell)
		}
		if trust {
			out[i].Trust = dailyWholeLotNet(out[i].TrustBuy, out[i].TrustSell)
		}
	}
	return out
}

func dailyWholeLotNet(buy, sell *float64) *float64 {
	if buy == nil || sell == nil || *buy < 0 || *sell < 0 || math.IsNaN(*buy) || math.IsNaN(*sell) || math.IsInf(*buy, 0) || math.IsInf(*sell, 0) {
		return nil
	}
	return Ptr((math.Floor(*buy/1000) - math.Floor(*sell/1000)) * 1000)
}
