package research

import (
	"context"

	"twstock/internal/industryflow"
)

// industryField is a figure of 資金流向 about the industry a stock belongs to
// (user, 2026-12-27: 快速選股加「所屬產業資金流入」). The numbers are the
// page's own of 近 5 天合計.
type industryField struct {
	id, unit, name, missing, note string
	// source is the readiness source its rows come with.
	source string
	value  func(industryflow.Place) (float64, bool)
}

func placeValue(v *float64) (float64, bool) {
	if v == nil {
		return 0, false
	}
	return *v, true
}

func placeRank(n int) (float64, bool) { return float64(n), n > 0 }

const (
	industryShareNote = "近 5 個交易日該產業占上市、上櫃股票成交金額的比例，減去更早 20 個交易日的平均比例。大於 0 表示交易往這個產業集中，不等於淨流入的現金"
	industryRankNote  = "全部產業（約 34 類）由大到小的名次，第 1 名流入最多。選「小於等於」並輸入 5 即前 5 名"
)

var industryFields = []industryField{
	{"industry_share5", "百分點", "所屬產業成交占比變化（近5日）", "這個產業近 5 日沒有成交", industryShareNote, "flow",
		func(p industryflow.Place) (float64, bool) { return placeValue(p.Share) }},
	{"industry_share5_rank", "名", "所屬產業成交占比變化名次（近5日）", "這個產業近 5 日沒有成交", industryShareNote + "。" + industryRankNote, "flow",
		func(p industryflow.Place) (float64, bool) { return placeRank(p.ShareRank) }},
	{"industry_inst5", "億元", "所屬產業法人買賣超（近5日）", "這一天的法人買賣超還沒公布", "該產業全部股票的外資、投信、自營商買賣超股數乘以當日均價的估算，近 5 個交易日合計", "flow_institution",
		func(p industryflow.Place) (float64, bool) { return placeValue(p.Institutions) }},
	{"industry_inst5_rank", "名", "所屬產業法人買賣超名次（近5日）", "這一天的法人買賣超還沒公布", "依近 5 個交易日法人買賣超金額排序。" + industryRankNote, "flow_institution",
		func(p industryflow.Place) (float64, bool) { return placeRank(p.InstRank) }},
	{"industry_broker5", "億元", "所屬產業主力買賣超（近5日）", "這一天的主力買賣超還沒公布", "該產業全部股票買賣超前 15 大分點的買賣超股數乘以當日均價的估算，近 5 個交易日合計", "flow_broker",
		func(p industryflow.Place) (float64, bool) { return placeValue(p.Broker) }},
	{"industry_broker5_rank", "名", "所屬產業主力買賣超名次（近5日）", "這一天的主力買賣超還沒公布", "依近 5 個交易日主力買賣超金額排序。" + industryRankNote, "flow_broker",
		func(p industryflow.Place) (float64, bool) { return placeRank(p.BrokerRank) }},
}

func industryFieldByID(id string) (industryField, bool) {
	for _, f := range industryFields {
		if f.id == id {
			return f, true
		}
	}
	return industryField{}, false
}

func needsIndustryFlow(d Definition) bool {
	for id := range NeededFields(d) {
		if _, ok := industryFieldByID(id); ok {
			return true
		}
	}
	return false
}

// applyIndustryFields sets the fields of every bar from the industry's
// figures of the day; a bar without one carries the reason.
func applyIndustryFields(ctx context.Context, src loadSource, bars []Bar, inst Instrument) error {
	if len(bars) == 0 {
		return nil
	}
	places := map[string]industryflow.Place{}
	if inst.Kind == "stock" {
		var err error
		if places, err = src.industryPlaces(ctx, inst.Symbol, bars[0].Date, bars[len(bars)-1].Date); err != nil {
			return err
		}
	}
	for i := range bars {
		b := &bars[i]
		if b.FieldInfo == nil {
			b.FieldInfo = map[string]ChipFieldInfo{}
		}
		place, found := places[b.Date]
		for _, f := range industryFields {
			info := ChipFieldInfo{Date: b.Date, Period: 5, Status: "complete", MissingDates: []string{}, Sources: []string{"資金流向"}, Algorithm: industryflow.PlacesAlgorithm, Note: place.Industry}
			b.Values[f.id] = nil
			value, ok := f.value(place)
			switch {
			case inst.Kind != "stock":
				info.Status, info.Reason = "not_applicable", "基金沒有所屬產業，不適用"
			case !found:
				info.Status, info.Reason = "missing_data", "這一天的產業資金還沒計算；自 "+industryflow.First+" 起，要先累積 14 個交易日"
			case !ok:
				info.Status, info.Reason = "missing_data", f.missing
			default:
				b.Values[f.id] = value
			}
			b.FieldInfo[f.id] = info
		}
	}
	return nil
}

func (d dbSource) industryPlaces(ctx context.Context, symbol, start, end string) (map[string]industryflow.Place, error) {
	return industryflow.SymbolPlaces(ctx, d.s, symbol, start, end)
}

// The days up to the run's last are read together: every stock of the run,
// on every date, then asks for the same.
func (c *screenCache) industryPlaces(ctx context.Context, symbol, start, end string) (map[string]industryflow.Place, error) {
	return c.db.industryPlaces(ctx, symbol, start, max(end, c.end))
}
