package httpapi

import (
	"fmt"
	"net/http"
	"time"
	"twstock/internal/analysis"
	"twstock/internal/marketdata"
)

func (s *Server) marketCatalog(w http.ResponseWriter, r *http.Request) {
	items, e := s.S.JSON(r.Context(), `SELECT to_jsonb(p)||jsonb_build_object('symbol',CASE WHEN id='TX' THEN 'FUT:TX:NEAR' ELSE 'IDX:'||id END) FROM market_products p ORDER BY CASE id WHEN 'TAIEX' THEN 0 WHEN 'TPEX' THEN 1 ELSE 2 END`)
	if e != nil {
		s.dbError(w, e)
		return
	}
	coverage, e := (marketdata.Repository{S: s.S}).Coverage(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"items": items, "coverage": coverage})
}
func (s *Server) marketHistory(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("symbol")
	if _, _, ok := marketdata.ParseID(id); !ok {
		fail(w, 404, "找不到指數或期貨")
		return
	}
	q := r.URL.Query()
	res := q.Get("interval")
	if res == "" {
		res = "day"
	}
	switch res {
	case "line", "day", "1", "5", "10", "15", "30", "60":
	default:
		fail(w, 400, "不支援的週期")
		return
	}
	session := q.Get("session")
	if session == "" {
		session = "all"
	}
	if session != "day" && session != "night" && session != "all" {
		fail(w, 400, "不支援的時段")
		return
	}
	date := q.Get("date")
	if date != "" && !analysis.ValidDate(date) {
		fail(w, 400, "日期格式錯誤")
		return
	}
	var revision int64
	if e := s.S.DB.QueryRow(r.Context(), `SELECT last_value FROM market_revision_seq`).Scan(&revision); e != nil {
		s.dbError(w, e)
		return
	}
	// Recovery can advance while no quote changes (including after the close).
	var recoveryVersion string
	if e := s.S.DB.QueryRow(r.Context(), `SELECT COALESCE(max(updated_at)::text,'') FROM intraday_recovery WHERE kind='market'`).Scan(&recoveryVersion); e != nil {
		s.dbError(w, e)
		return
	}
	s.cached(w, r, fmt.Sprintf("market-history:%s:%s:%s:%s:%d:%s:%t", id, res, date, session, revision, recoveryVersion, user(r).admin()), func() (any, error) {
		return (marketdata.Repository{S: s.S}).History(r.Context(), id, res, date, session, user(r).admin())
	})
}
func (s *Server) marketQuotes(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := marketdata.ParseID(r.PathValue("symbol")); !ok {
		fail(w, 404, "找不到指數或期貨")
		return
	}
	out, e := (marketdata.Repository{S: s.S}).Quotes(r.Context(), r.PathValue("symbol"))
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, out)
}
func (s *Server) marketContracts(w http.ResponseWriter, r *http.Request) {
	p, _, ok := marketdata.ParseID(r.PathValue("symbol"))
	if !ok {
		fail(w, 404, "找不到指數或期貨")
		return
	}
	items, e := s.S.JSON(r.Context(), `SELECT to_jsonb(c)||jsonb_build_object('symbol','FUT:TX:'||month) FROM market_contracts c WHERE product=$1 ORDER BY month DESC`, p)
	if e != nil {
		s.dbError(w, e)
		return
	}
	calendar, err := (marketdata.Repository{S: s.S}).Calendar(r.Context())
	if err != nil {
		s.dbError(w, err)
		return
	}
	for _, item := range items {
		if item["expires_on"] == nil {
			month, _ := item["month"].(string)
			ex := calendar.ContractExpiry(month)
			if !ex.IsZero() {
				item["expires_on"] = ex.Format("2006-01-02")
				item["expiry_source"] = "契約第三個星期三及休市順延規則"
			}
		}
	}
	write(w, 200, map[string]any{"items": items})
}
func (s *Server) marketImport(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Symbol  string `json:"symbol"`
		Dataset string `json:"dataset"`
		Start   string `json:"start"`
		End     string `json:"end"`
	}
	if !decode(w, r, &b) {
		return
	}
	p, _, ok := marketdata.ParseID(b.Symbol)
	if !ok || !analysis.ValidDate(b.Start) || !analysis.ValidDate(b.End) || b.Start > b.End || marketdata.Day(b.End).Sub(marketdata.Day(b.Start)) > 6*366*24*time.Hour {
		fail(w, 400, "請選擇標的及有效日期範圍（最多六年）")
		return
	}
	ds := b.Dataset
	if ds == "day" {
		if p == "TX" {
			ds = "future_daily"
		} else {
			ds = "index_daily"
		}
	} else if ds == "minute" {
		ds = map[string]string{"TX": "future_minute", "TAIEX": "taiex_minute", "TPEX": "tpex_minute"}[p]
	} else {
		fail(w, 400, "請選擇日線或分鐘資料")
		return
	}
	tasks := []marketdata.Task{}
	for d := marketdata.Day(b.Start); !d.After(marketdata.Day(b.End)); d = d.AddDate(0, 0, 1) {
		s := d.Format("2006-01-02")
		tasks = append(tasks, marketdata.Task{Product: p, Dataset: ds, Start: s, End: s})
		if p == "TAIEX" && ds == "taiex_minute" {
			tasks = append(tasks, marketdata.Task{Product: p, Dataset: "taiex_activity", Start: s, End: s})
		}
	}
	uid := user(r).ID
	worker := marketdata.Worker{S: s.S}
	id, e := worker.Queue(r.Context(), "manual:"+p+ds+":"+b.Start+":"+time.Now().Format(time.RFC3339Nano), b.End, tasks, &uid)
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 202, jobResult(id))
}
