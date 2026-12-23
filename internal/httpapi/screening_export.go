package httpapi

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"time"

	"github.com/xuri/excelize/v2"
	"twstock/internal/research"
	"twstock/internal/screenexport"
)

func (s *Server) exportScreening(w http.ResponseWriter, r *http.Request, run map[string]any, status, order string, date any, filenameDate string) {
	format := r.URL.Query().Get("format")
	mime := map[string]string{"csv": "text/csv; charset=utf-8", "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "json": "application/json; charset=utf-8"}[format]
	if mime == "" {
		fail(w, 400, "請選擇 Excel、CSV 或 JSON 格式")
		return
	}
	raw, err := json.Marshal(run["definition"])
	var d research.ScreenDefinition
	if err == nil {
		err = json.Unmarshal(raw, &d)
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	columns, items, rows, err := screenexport.Results(r.Context(), s.S.DB, r.PathValue("id"), status, date, d, order)
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer rows.Close()
	file, err := os.CreateTemp("", "screening-*")
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer os.Remove(file.Name())
	defer file.Close()
	output := bufio.NewWriter(file)
	switch format {
	case "csv":
		err = screenexport.WriteCSV(output, columns, items)
	case "xlsx":
		err = screenexport.WriteXLSX(output, columns, items)
	case "json":
		err = screenexport.WriteJSON(output, columns, items)
	}
	if errors.Is(err, excelize.ErrMaxRows) {
		fail(w, 422, "資料超過單張 Excel 工作表容量，請選擇 CSV 或 JSON")
		return
	}
	if err == nil {
		err = output.Flush()
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	category := status
	if category == "" {
		category = "all"
	}
	w.Header().Set("Content-Type", mime)
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="screening-%s-%s-%s.%s"`, filenameDate, r.PathValue("id"), category, format))
	http.ServeContent(w, r, "screening."+format, time.Time{}, file)
}
