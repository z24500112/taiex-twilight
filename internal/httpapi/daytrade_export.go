package httpapi

import (
	"bytes"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"

	"github.com/xuri/excelize/v2"
	"twstock/internal/screenexport"
)

// The 當沖 page's export: the list shown (做多 or 做空) in the order the page
// sorts it, with its columns, as Excel, CSV or JSON. Ratios are decimals
// marked 小數比例, as the screening export writes them: percentages in
// Excel and CSV, decimals in JSON.

var daytradeSortKeys = map[string]bool{"rank": true, "symbol": true, "close": true, "volume_lots": true, "turnover3": true,
	"turnover": true, "ma20_slope": true, "macd_signal": true, "osc": true, "boll_position": true, "bandwidth_lower": true, "bandwidth": true}

// daytradeOrder is the rows' order when sorted by a column as the page sorts
// them: a missing value goes last either way, equal values keep the list's
// order (its 排名).
func daytradeOrder(items []daytradeItem, key, dir string) []int {
	order := make([]int, len(items))
	for i := range order {
		order[i] = i
	}
	value := func(i int) *float64 {
		it := items[i]
		switch key {
		case "rank":
			v := float64(i)
			return &v
		case "close":
			return &it.Close
		case "volume_lots":
			return &it.VolumeLots
		case "turnover3":
			return &it.Turnover3
		case "turnover":
			return &it.Turnover
		case "ma20_slope":
			return it.MA20Slope
		case "macd_signal":
			return it.MACDSignal
		case "osc":
			return it.OSC
		case "boll_position":
			return it.BollPosition
		case "bandwidth_lower":
			return it.BandwidthLower
		case "bandwidth":
			return it.Bandwidth
		}
		return nil
	}
	asc := dir == "asc"
	sort.SliceStable(order, func(a, b int) bool {
		i, j := order[a], order[b]
		if key == "symbol" {
			if items[i].Symbol != items[j].Symbol {
				return (items[i].Symbol < items[j].Symbol) == asc
			}
			return i < j
		}
		x, y := value(i), value(j)
		if x == nil || y == nil {
			if (x == nil) != (y == nil) {
				return y == nil
			}
			return i < j
		}
		if *x != *y {
			return (*x < *y) == asc
		}
		return i < j
	})
	return order
}

func daytradeExportColumns() []screenexport.Column {
	return []screenexport.Column{
		{Key: "side", Label: "方向"}, {Key: "rank", Label: "排名"}, {Key: "symbol", Label: "代號"}, {Key: "name", Label: "名稱"},
		{Key: "market", Label: "市場"}, {Key: "date", Label: "資料日"}, {Key: "next", Label: "適用交易日"},
		{Key: "close", Label: "收盤價（元）"}, {Key: "change_rate", Label: "漲跌幅", Unit: "小數比例"},
		{Key: "volume_lots", Label: "成交張數"}, {Key: "turnover3", Label: "近 3 日平均週轉率", Unit: "小數比例"},
		{Key: "turnover", Label: "當日週轉率", Unit: "小數比例"}, {Key: "ma20_slope", Label: "月線斜率", Unit: "小數比例"},
		{Key: "macd_signal", Label: "MACD 訊號線"}, {Key: "osc", Label: "OSC"}, {Key: "boll_position", Label: "布林位階"},
		{Key: "bandwidth_lower", Label: "布林帶寬（下軌）", Unit: "小數比例"}, {Key: "bandwidth", Label: "布林帶寬（國際）", Unit: "小數比例"},
		{Key: "disposition", Label: "處置"}, {Key: "suspension", Label: "暫停先賣後買"},
	}
}

func daytradeExportRows(list daytradeList, side string, key, dir string) []map[string]any {
	items, name := list.Long, "做多"
	if side == "short" {
		items, name = list.Short, "做空"
	}
	number := func(v *float64) any {
		if v == nil {
			return nil
		}
		return *v
	}
	slash := func(d string) string { return strings.ReplaceAll(d, "-", "/") }
	rows := []map[string]any{}
	for _, i := range daytradeOrder(items, key, dir) {
		it := items[i]
		disposition, suspension := "", ""
		if d := it.Disposition; d != nil {
			disposition = "處置中 " + slash(d.Start) + "～" + slash(d.End)
			if d.MatchMinutes > 0 {
				disposition += fmt.Sprintf("，每 %d 分鐘撮合", d.MatchMinutes)
			}
		}
		if d := it.Suspension; d != nil {
			suspension = strings.TrimLeft(d.Reason+"，至 "+slash(d.End), "，")
		}
		rows = append(rows, map[string]any{"side": name, "rank": i + 1, "symbol": it.Symbol, "name": it.Name, "market": it.Market,
			"date": list.Date, "next": list.Next, "close": it.Close, "change_rate": number(it.ChangeRate), "volume_lots": it.VolumeLots,
			"turnover3": it.Turnover3, "turnover": it.Turnover, "ma20_slope": number(it.MA20Slope), "macd_signal": number(it.MACDSignal),
			"osc": number(it.OSC), "boll_position": number(it.BollPosition), "bandwidth_lower": number(it.BandwidthLower),
			"bandwidth": number(it.Bandwidth), "disposition": disposition, "suspension": suspension})
	}
	return rows
}

// daytradeExport writes the 做多 or 做空 list of a day as Excel, CSV or JSON;
// side=both, Excel only, writes both as two sheets of one workbook (user,
// 2026-12-21: one export for the page, CSV and JSON ask which list).
func (s *Server) daytradeExport(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	format := q.Get("format")
	mime := map[string]string{"csv": "text/csv; charset=utf-8", "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "json": "application/json; charset=utf-8"}[format]
	if mime == "" {
		fail(w, 400, "請選擇 Excel、CSV 或 JSON 格式")
		return
	}
	side := q.Get("side")
	if side != "long" && side != "short" && (side != "both" || format != "xlsx") {
		fail(w, 400, "請選擇做多或做空名單")
		return
	}
	key, dir := q.Get("sort"), q.Get("dir")
	if key == "" {
		key, dir = "turnover3", "desc"
	}
	if !daytradeSortKeys[key] || (dir != "asc" && dir != "desc") {
		fail(w, 400, "排序欄位錯誤")
		return
	}
	list, code, msg, err := s.daytradeList(r.Context(), q.Get("date"))
	if err != nil {
		s.dbError(w, err)
		return
	}
	if msg != "" {
		fail(w, code, msg)
		return
	}
	columns := daytradeExportColumns()
	rowsOf := func(side string) screenexport.Rows {
		data := daytradeExportRows(list, side, key, dir)
		return func(yield func(map[string]any, error) bool) {
			for _, row := range data {
				if !yield(row, nil) {
					return
				}
			}
		}
	}
	var out bytes.Buffer
	name := fmt.Sprintf("daytrade-%s-%s.%s", list.Date, side, format)
	switch {
	case side == "both":
		err = screenexport.WriteSheetsXLSX(&out, columns, screenexport.Sheet{Name: "做多", Rows: rowsOf("long")}, screenexport.Sheet{Name: "做空", Rows: rowsOf("short")})
		name = fmt.Sprintf("daytrade-%s.xlsx", list.Date)
	case format == "csv":
		err = screenexport.WriteCSV(&out, columns, rowsOf(side))
	case format == "xlsx":
		err = screenexport.WriteSheetXLSX(&out, "當沖名單", columns, rowsOf(side))
	case format == "json":
		err = screenexport.WriteJSON(&out, columns, rowsOf(side))
	}
	if errors.Is(err, excelize.ErrMaxRows) {
		fail(w, 422, "資料超過單張 Excel 工作表容量，請選擇 CSV 或 JSON")
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	w.Header().Set("Content-Type", mime)
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, name))
	w.Write(out.Bytes())
}
