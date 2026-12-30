package research

import (
	"context"
	"fmt"

	"twstock/internal/valuation"
)

// ValuationAlgorithm names the figures of a stock's 估值 a screening can ask
// for (user, 2026-12-23): the stock page's own report of each day
// (internal/valuation), derived from what was public that day.
const ValuationAlgorithm = "valuation-days-v" + valuation.Version

type valuationField struct {
	id, column, name, missing, note string
}

var valuationFields = []valuationField{
	{"valuation_discount", "discount", "現價低於中性合理價幅度", "這一天算不出合理價區間",
		"1 − 收盤價 ÷ 個股頁「估值」的綜合中性合理價；正數是低於合理價，負數是高於。例如大於等於 20% 是比中性合理價便宜兩成以上"},
	{"valuation_river", "river", "本益比河流位置（近五年）", "預估沒有獲利，或可用的歷史本益比不到半年",
		"目前預估本益比在該股近五年每週預估本益比中的位置：0% 是五年最低，100% 是五年最高"},
	{"valuation_growth", "growth", "預估每股盈餘年增率（未來四季）", "沒有預估每股盈餘，或近四季沒有獲利",
		"未來四季預估每股盈餘 ÷ 近四季每股盈餘 − 1。法人預估滿一年的股票用法人預估，其餘用本站推算"},
	{"target_change90", "target_change", "法人目標價 90 天調整幅度", "近 90 天沒有法人目標價，或沒有更早的可以比較",
		"最近一次 FactSet 目標價中位數（90 天內）和更早 90 天內的最後一次相比；沒有更早的就和近 90 天的第一次比，中間有股票分割則不比。約兩百檔股票有資料"},
	{"roe4", "roe", "股東權益報酬率（近四季）", "近四季財報不完整",
		"近四季歸屬母公司淨利 ÷ 期初與期末股東權益平均"},
}

func valuationFieldByID(id string) (valuationField, bool) {
	for _, f := range valuationFields {
		if f.id == id {
			return f, true
		}
	}
	return valuationField{}, false
}

func needsValuation(d Definition) bool {
	for id := range NeededFields(d) {
		if _, ok := valuationFieldByID(id); ok {
			return true
		}
	}
	return false
}

// valuationReach is how many of the last days d's valuation operands read.
func valuationReach(d Definition) int {
	reach := 0
	operand := func(o Operand, extra int) {
		if _, ok := valuationFieldByID(o.Field); ok {
			reach = max(reach, o.Lag+max(o.Window, 1)+extra)
		}
	}
	var visit func(Condition, int)
	visit = func(c Condition, extra int) {
		if c.Op == "count" || c.Op == "consecutive" {
			extra += c.Window - 1
		}
		operand(c.Left, extra)
		operand(c.Right, extra)
		for _, ch := range c.Children {
			visit(ch, extra)
		}
	}
	visit(d.Entry, 0)
	operand(d.Sort, 0)
	// A crossing also reads the day before.
	return reach + 1
}

// valuationMissing is the most days of a stock derived while a screening runs.
const valuationMissing = 5

// valuationAbsent is why a day without a row has no value.
const valuationAbsent = "這一天沒有收盤價，或估值尚未計算"

// applyValuationFields sets the fields from the days computed after the close
// (valuation_days). Days not there yet, tonight's before they are computed
// or before the table's first, are derived now when a condition reads them.
func applyValuationFields(ctx context.Context, src loadSource, bars []Bar, d Definition, inst Instrument) error {
	if len(bars) == 0 {
		return nil
	}
	rows := map[string]map[string]any{}
	if inst.Kind == "stock" {
		stored, err := src.valuationRows(ctx, inst.Symbol, bars[0].Date, bars[len(bars)-1].Date)
		if err != nil {
			return err
		}
		for _, r := range stored {
			rows[text(r["date"])] = r
		}
		left := valuationMissing
		for i := len(bars) - 1; i >= max(0, len(bars)-valuationReach(d)) && left > 0; i-- {
			if bars[i].Gap || bars[i].Untraded || rows[bars[i].Date] != nil {
				continue
			}
			left--
			r, err := src.valuationOn(ctx, inst.Symbol, bars[i].Date)
			if err != nil {
				return err
			}
			if r != nil {
				rows[bars[i].Date] = r
			}
		}
	}
	for i := range bars {
		b := &bars[i]
		if b.FieldInfo == nil {
			b.FieldInfo = map[string]ChipFieldInfo{}
		}
		row := rows[b.Date]
		for _, f := range valuationFields {
			info := ChipFieldInfo{Date: b.Date, Status: "complete", MissingDates: []string{}, Sources: []string{"個股估值"}, Algorithm: ValuationAlgorithm}
			b.Values[f.id] = nil
			value, ok := num(row[f.column])
			switch {
			case inst.Kind != "stock":
				info.Status, info.Reason = "not_applicable", "基金沒有每股盈餘，不適用"
			case row == nil:
				info.Status, info.Reason = "missing_data", valuationAbsent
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

const valuationSQL = `SELECT to_jsonb(v) FROM valuation_days v WHERE symbol=$1 AND date BETWEEN $2::date AND $3::date AND version='` + valuation.Version + `'`

func (d dbSource) valuationRows(ctx context.Context, symbol, start, end string) ([]map[string]any, error) {
	return d.s.JSON(ctx, valuationSQL, symbol, start, end)
}

// valuationOn derives one day; nil without a close that day.
func (d dbSource) valuationOn(ctx context.Context, symbol, date string) (map[string]any, error) {
	days, err := valuation.Days(ctx, d.s.DB, symbol, date, date)
	if err != nil {
		return nil, fmt.Errorf("%s 估值：%w", symbol, err)
	}
	if len(days) == 0 {
		return nil, nil
	}
	v := days[0]
	out := map[string]any{"date": v.Date}
	for column, value := range map[string]*float64{"discount": v.Discount, "river": v.River, "growth": v.Growth, "target_change": v.Target, "roe": v.Return} {
		if value != nil {
			out[column] = *value
		}
	}
	return out, nil
}

func (c *screenCache) valuationRows(ctx context.Context, symbol, start, end string) ([]map[string]any, error) {
	if symbol != c.symbol || end > c.end {
		return c.db.valuationRows(ctx, symbol, start, end)
	}
	if c.valued == nil {
		rows, err := c.db.raw(ctx, start, valuationSQL, symbol, start, c.end)
		if err != nil {
			return nil, err
		}
		c.valued = rows
	}
	if start < c.valued.start {
		return c.db.valuationRows(ctx, symbol, start, end)
	}
	return c.valued.between(start, end), nil
}

func (c *screenCache) valuationOn(ctx context.Context, symbol, date string) (map[string]any, error) {
	if symbol != c.symbol {
		return c.db.valuationOn(ctx, symbol, date)
	}
	if row, ok := c.valuedNow[date]; ok {
		return row, nil
	}
	row, err := c.db.valuationOn(ctx, symbol, date)
	if err != nil {
		return nil, err
	}
	if c.valuedNow == nil {
		c.valuedNow = map[string]map[string]any{}
	}
	c.valuedNow[date] = row
	return row, nil
}
