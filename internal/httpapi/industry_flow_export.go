package httpapi

import (
	"bytes"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"twstock/internal/industryflow"
	"twstock/internal/screenexport"
	"twstock/internal/store"
)

// 資金流向's Excel (user, 2027-01-01): the industries of the frame shown, in
// the order of the measure chosen, the stocks of the industry that is open,
// and every frame of the range by each measure.

var flowMeasureNames = map[string][2]string{"share": {"成交占比變化", "百分點"}, "inst": {"法人買賣超", "億元"}, "foreign": {"外資買賣超", "億元"}, "trust": {"投信買賣超", "億元"}, "broker": {"主力買賣超", "億元"}}

func (s *Server) industryFlowExport(w http.ResponseWriter, r *http.Request) {
	ctx, q := r.Context(), r.URL.Query()
	unit, measure, name := q.Get("unit"), q.Get("measure"), q.Get("industry")
	if measure == "" {
		measure = "share"
	}
	read, limit, longest, before := industryflow.UnitDay, flowDays, 250, 20
	switch unit {
	case industryflow.UnitDay, industryflow.UnitWeek:
	case industryflow.UnitMonth:
		read, limit, longest, before = unit, flowMonths, flowMonths, 60
	default:
		fail(w, 400, "播放單位只有天與月")
		return
	}
	if _, ok := flowMeasureNames[measure]; !ok {
		fail(w, 400, "請選擇成交占比、法人、外資、投信或主力")
		return
	}
	flow, err := industryflow.Read(ctx, s.S.DB, read, limit)
	if err != nil {
		s.dbError(w, err)
		return
	}
	names, err := s.heatIndustries.Names(ctx, s.S)
	if err != nil {
		s.dbError(w, err)
		return
	}
	live := ""
	if read == industryflow.UnitDay {
		today, err := industryflow.ReadToday(ctx, s.S.DB, store.TaipeiNow().Format(time.DateOnly), names)
		if err != nil {
			s.dbError(w, err)
			return
		}
		flow = industryflow.WithToday(flow, today)
		if today != nil && today.Live {
			live = today.Date
		}
	}
	frames := industryflow.Play(flow, unit, boundedInt(q.Get("range"), 60, 1, longest), live)
	at := len(frames) - 1
	if date := q.Get("date"); date != "" {
		at = slices.IndexFunc(frames, func(m industryflow.Moment) bool { return m.Date == date })
	}
	if at < 0 {
		fail(w, 404, "這個範圍裡沒有這一天的資金流向")
		return
	}
	if name != "" && !slices.Contains(flow.Industries, name) {
		fail(w, 404, "找不到這個產業")
		return
	}
	frame := frames[at]
	columns, rows := flowRanking(flow.Industries, frames, at, measure, unit)
	sheets := []screenexport.Sheet{{Name: "產業排行", Rows: rows}}
	if name != "" {
		sheet, err := s.flowStocksSheet(r, names, name, frame, before)
		if err != nil {
			s.dbError(w, err)
			return
		}
		sheets = append(sheets, sheet)
	}
	order := industryflow.Ranked(flow.Industries, frame, measure)
	for _, m := range append([]string{measure}, slices.DeleteFunc(slices.Clone(industryflow.Measures), func(x string) bool { return x == measure })...) {
		sheets = append(sheets, flowHistory(flow.Industries, frames, order, m))
	}
	var out bytes.Buffer
	if err = screenexport.WriteSheetsXLSX(&out, columns, sheets...); err != nil {
		s.dbError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="industry-flow-%s-%s.xlsx"; filename*=UTF-8''%s`, unit, frame.Date,
		url.PathEscape(fmt.Sprintf("暮盤_資金流向_%s_%s.xlsx", map[string]string{"day": "單日", "week": "近5日", "month": "月"}[unit], frame.Date))))
	w.Write(out.Bytes())
}

func rowsOf(list []map[string]any) screenexport.Rows {
	return func(yield func(map[string]any, error) bool) {
		for _, row := range list {
			if !yield(row, nil) {
				return
			}
		}
	}
}

// figure is a number for a cell, empty when there is none.
func figure(v *float64, scale, digits float64) any {
	if v == nil || math.IsNaN(*v) || math.IsInf(*v, 0) {
		return nil
	}
	p := math.Pow(10, digits)
	return math.Round(*v*scale*p)/p + 0
}

func flowRanking(names []string, frames []industryflow.Moment, at int, measure, unit string) ([]screenexport.Column, screenexport.Rows) {
	frame, count := frames[at], "天"
	if unit == industryflow.UnitMonth {
		count = "個月"
	}
	title := flowMeasureNames[measure][0]
	columns := []screenexport.Column{{Key: "rank", Label: "名次"}, {Key: "industry", Label: "產業"}, {Key: "from", Label: "起日"}, {Key: "to", Label: "迄日"},
		{Key: "share", Label: "成交占比變化（百分點）"}, {Key: "inst", Label: "法人買賣超（億元）"}, {Key: "foreign", Label: "外資買賣超（億元）"}, {Key: "trust", Label: "投信買賣超（億元）"}, {Key: "broker", Label: "主力買賣超（億元）"},
		{Key: "streak", Label: title + "連續（" + count + "，負數是流出）"}, {Key: "move", Label: "漲跌幅", Unit: "小數比例"}, {Key: "amount", Label: "日均成交金額（億元）"}, {Key: "part", Label: "成交占比", Unit: "小數比例"},
		{Key: "up", Label: "上漲家數"}, {Key: "down", Label: "下跌家數"}, {Key: "stocks", Label: "成交家數"}, {Key: "note", Label: "備註"}}
	note := ""
	switch {
	case frame.Live:
		note = "盤中資料，還沒有法人與主力"
	case frame.Partial:
		note = "最後一天的法人或主力還沒公布"
	}
	rows := []map[string]any{}
	for n, i := range industryflow.Ranked(names, frame, measure) {
		p := frame.Points[i]
		row := map[string]any{"industry": names[i], "from": frame.From, "to": frame.To, "share": figure(p.Delta, 1, 3), "inst": figure(p.Inst, 1, 2), "foreign": figure(p.Foreign, 1, 2), "trust": figure(p.Trust, 1, 2), "broker": figure(p.Broker, 1, 2),
			"streak": industryflow.Streak(frames, at, i, measure), "move": figure(p.Move, .01, 5), "amount": figure(&p.Amount, 1, 2), "part": figure(&p.Share, .01, 5), "up": p.Up, "down": p.Down, "stocks": p.Stocks, "note": note}
		if industryflow.Measured(p, measure) != nil {
			row["rank"] = n + 1
		}
		rows = append(rows, row)
	}
	return columns, rowsOf(rows)
}

// flowHistory is one measure of every industry, a column for each frame.
func flowHistory(names []string, frames []industryflow.Moment, order []int, measure string) screenexport.Sheet {
	columns := []screenexport.Column{{Key: "industry", Label: "產業（" + flowMeasureNames[measure][1] + "）"}}
	for _, m := range frames {
		label := strings.ReplaceAll(m.Date, "-", "/")
		if m.Live {
			label += " 盤中"
		}
		columns = append(columns, screenexport.Column{Key: m.Date, Label: label})
	}
	// The ones with nothing traded in the frame shown come after it.
	all := slices.Clone(order)
	for i := range names {
		if !slices.Contains(all, i) {
			all = append(all, i)
		}
	}
	digits := 2.
	if measure == "share" {
		digits = 3
	}
	rows := []map[string]any{}
	for _, i := range all {
		row := map[string]any{"industry": names[i]}
		for _, m := range frames {
			row[m.Date] = figure(industryflow.Measured(m.Points[i], measure), 1, digits)
		}
		rows = append(rows, row)
	}
	return screenexport.Sheet{Name: flowMeasureNames[measure][0], Rows: rowsOf(rows), Columns: columns}
}

func (s *Server) flowStocksSheet(r *http.Request, names map[string]string, name string, frame industryflow.Moment, before int) (screenexport.Sheet, error) {
	ctx := r.Context()
	var stocks []industryflow.Stock
	var err error
	if frame.Live && frame.From == frame.To {
		stocks, err = industryflow.LiveStocks(ctx, s.S.DB, names, name, frame.Date, before)
	} else {
		stocks, err = industryflow.Stocks(ctx, s.S.DB, names, name, frame.From, frame.To, before)
	}
	if err != nil {
		return screenexport.Sheet{}, err
	}
	watched, err := s.watchedSymbols(ctx, user(r).ID)
	if err != nil {
		return screenexport.Sheet{}, err
	}
	columns := []screenexport.Column{{Key: "symbol", Label: "代號"}, {Key: "name", Label: "名稱"}, {Key: "market", Label: "市場"}, {Key: "close", Label: "收盤價（元）"}, {Key: "move", Label: "漲跌幅", Unit: "小數比例"},
		{Key: "amount", Label: "日均成交金額（億元）"}, {Key: "base", Label: "平常日均成交（億元）"}, {Key: "times", Label: "是平常的幾倍"}, {Key: "foreign", Label: "外資買賣超（億元）"}, {Key: "trust", Label: "投信買賣超（億元）"},
		{Key: "dealer", Label: "自營商買賣超（億元）"}, {Key: "broker", Label: "主力買賣超（億元）"}, {Key: "watched", Label: "自選"}}
	rows := []map[string]any{}
	for _, x := range stocks {
		row := map[string]any{"symbol": x.Symbol, "name": x.Name, "market": x.Market, "close": figure(x.Close, 1, 2), "move": figure(x.Move, .01, 4), "amount": figure(x.Amount, .01, 3), "base": figure(x.Base, .01, 3),
			"foreign": figure(x.Foreign, .01, 3), "trust": figure(x.Trust, .01, 3), "dealer": figure(x.Dealer, .01, 3), "broker": figure(x.Broker, .01, 3)}
		if x.Amount != nil && x.Base != nil && *x.Base > 0 {
			times := *x.Amount / *x.Base
			row["times"] = figure(&times, 1, 2)
		}
		if watched[x.Symbol] {
			row["watched"] = "自選"
		}
		rows = append(rows, row)
	}
	// Excel refuses these in the name of a sheet, and more than 31 characters.
	title := []rune(strings.NewReplacer(":", "", "\\", "", "/", "", "?", "", "*", "", "[", "", "]", "").Replace(name))
	return screenexport.Sheet{Name: string(title[:min(len(title), 28)]) + "的股票", Rows: rowsOf(rows), Columns: columns}, nil
}
