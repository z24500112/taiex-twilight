// Package r4test builds a small stand-in for the accepted R4 workbook, with
// the sheets, tables and formula columns the export fills, so that tests do
// not need the user's own workbook (which stays out of the repository).
package r4test

import (
	"bytes"
	"fmt"

	"github.com/xuri/excelize/v2"
)

// Template returns the stand-in workbook.
func Template() ([]byte, error) {
	f := excelize.NewFile()
	defer f.Close()
	if e := f.SetSheetName("Sheet1", "今日總覽"); e != nil {
		return nil, e
	}
	for _, name := range []string{"每日總指標", "大回檔驗收", "反轉守底驗收", "條件取捨"} {
		if _, e := f.NewSheet(name); e != nil {
			return nil, e
		}
	}
	set := func(sheet, cell string, v any) {
		f.SetCellValue(sheet, cell, v)
	}
	formula := func(sheet, cell, text string) {
		f.SetCellFormula(sheet, cell, text)
	}
	header := func(sheet string, row int, last string) {
		n, _ := excelize.ColumnNameToNumber(last)
		for c := 1; c <= n; c++ {
			name, _ := excelize.ColumnNumberToName(c)
			set(sheet, fmt.Sprintf("%s%d", name, row), "欄"+name)
		}
	}
	table := func(sheet, name, ref string) error {
		return f.AddTable(sheet, &excelize.Table{Range: ref, Name: name, StyleName: "TableStyleLight9"})
	}

	set("今日總覽", "B36", "以下為截至12/01的固定驗收快照；12/02–12/04無新接受提醒。")
	set("今日總覽", "B41", "R4 沒有宣稱勝率提高。原7／7是已發生大回檔的捕捉率；每次獨立警報的命中率是7／19。")
	set("今日總覽", "B44", "資料：12/02–12/04模型必需輸入已以官方資料核對。")

	d := "每日總指標"
	set(d, "A2", "暮盤 R4｜每日原引擎結果與有效事件判讀")
	set(d, "A3", "A:AV 保留原 R1 歷史，新增完整日資料至2026/12/04。")
	header(d, 7, "BT")
	fill, _ := f.NewStyle(&excelize.Style{Fill: excelize.Fill{Type: "pattern", Pattern: 1, Color: []string{"F2F5F8"}}})
	date, _ := f.NewStyle(&excelize.Style{NumFmt: 14})
	for _, row := range []int{8, 9} {
		set(d, fmt.Sprintf("A%d", row), 43100+row) // 2018-01-0x
		f.SetCellStyle(d, fmt.Sprintf("A%d", row), fmt.Sprintf("A%d", row), date)
		set(d, fmt.Sprintf("B%d", row), 10000.5)
		formula(d, fmt.Sprintf("AF%d", row), fmt.Sprintf(`IF(AND(ISNUMBER(V%d),ISNUMBER(AE%d),AE%d>0),V%d/AE%d,"資料不足")`, row, row, row, row, row))
		formula(d, fmt.Sprintf("BJ%d", row), fmt.Sprintf(`IF(AW%d<>"完整","資料不足，暫不下新結論","判讀")`, row))
		formula(d, fmt.Sprintf("BK%d", row), fmt.Sprintf(`IF(AZ%d=1,"警報有效","目前未啟動")`, row))
		formula(d, fmt.Sprintf("BL%d", row), fmt.Sprintf(`IF(AX%d=3,"再破底警戒有效","無新有效預測")`, row))
		formula(d, fmt.Sprintf("BM%d", row), fmt.Sprintf(`IF(AX%d=2,"價格反轉有效","前波已結案")`, row))
		formula(d, fmt.Sprintf("BN%d", row), fmt.Sprintf(`IF(Y%d<>"",Y%d,"無有效鎖點")`, row, row))
		formula(d, fmt.Sprintf("BS%d", row), fmt.Sprintf(`IF(OR(BQ%d="",BR%d=""),"n.a.",BQ%d/SUM(BQ%d:BR%d))`, row, row, row, row, row))
	}
	f.SetCellStyle(d, "B9", "B9", fill)
	set(d, "AT8", 0)
	set(d, "AU8", 0)
	formula(d, "AT9", `IF(AND(ISNUMBER(P9),ISNUMBER(P8)),P9-P8,"資料不足")`)
	formula(d, "AU9", `IF(AND(ISNUMBER(S9),ISNUMBER(S8)),S9-S8,"資料不足")`)
	if e := table(d, "每日四狀態與籌碼", "A7:AV9"); e != nil {
		return nil, e
	}

	w := "大回檔驗收"
	formula(w, "B8", `COUNTIFS(I15:I16,"是")`)
	formula(w, "C8", `COUNT(A15:A16)`)
	formula(w, "B9", `COUNTIFS(G28:G29,"命中15%")`)
	header(w, 14, "M")
	set(w, "A23", "完整回放截止11/30。7/7是大回檔捕捉率，7/19才是去重提醒命中率。")
	header(w, 27, "M")
	set(w, "A51", "本頁風險群存續保留11/30快照。")
	if e := table(w, "大回檔母波", "A14:M16"); e != nil {
		return nil, e
	}
	if e := table(w, "去重警報家族", "A27:M29"); e != nil {
		return nil, e
	}

	n := "反轉守底驗收"
	set(n, "A4", "原提醒到11/30，價格2、再破底3補驗至12/1。")
	formula(n, "C8", `COUNTIFS($A$26:$A$27,"價格反轉偏多",$D$26:$D$27,"是")`)
	set(n, "A23", "第4項主顯示8筆；另3筆同日價格2優先，原守底11筆另列，不混成一個勝率。")
	header(n, 25, "AD")
	set(n, "A55", "原提醒B欄、推薦版接受D欄。")
	set(n, "A60", "鎖定收盤低點")
	set(n, "A61", 36033.29)
	formula(n, "C61", "A61*1.15")
	set(n, "A64", "以上目標只用既定規則驗收。")
	if e := table(n, "全部反轉守底提醒", "A25:AD27"); e != nil {
		return nil, e
	}

	c := "條件取捨"
	set(c, "B3", "更新至2026/12/04收盤；原 V17 條件與事件時序不改。")
	set(c, "B30", "目前三個事件的生命週期")
	set(c, "C67", "r1_replayed_20261204.json｜完整計算2171日。")
	set(c, "C70", "原A:AV歷史截至12/01保留。")

	var buf bytes.Buffer
	if e := f.Write(&buf); e != nil {
		return nil, e
	}
	return buf.Bytes(), nil
}
