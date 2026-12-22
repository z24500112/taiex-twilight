package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/analysis"
	"twstock/internal/valuation"
)

// companyNote is the statement both valuation views carry.
const companyNote = "這是依公開資料計算的模型估算，不是個人化的投資建議，本站也不是持牌的投資顧問。"

// companyProfile is 公司基本資料 as the exchanges and MOPS publish it.
type companyProfile struct {
	Name         string          `json:"name"`
	Market       string          `json:"market"`
	DataDate     string          `json:"data_date"`
	FoundedOn    *string         `json:"founded_on"`
	ListedOn     *string         `json:"listed_on"`
	ParValue     string          `json:"par_value"`
	IssuedShares *int64          `json:"issued_shares"`
	Details      json.RawMessage `json:"details"`
	Business     string          `json:"business"`
	BusinessAt   *time.Time      `json:"business_at"`
}

// company is the stock page's 公司基本資料, 估值 and 估值圖表 (user,
// 2026-12-22): the company's profile, and its earnings and valuation as of
// the chart's date, from what was public then. Funds have neither.
func (s *Server) company(w http.ResponseWriter, r *http.Request) {
	ctx, symbol := r.Context(), r.PathValue("symbol")
	date := r.URL.Query().Get("date")
	if date == "" {
		date = time.Now().In(taipeiZone()).Format(time.DateOnly)
	}
	if !analysis.ValidDate(date) {
		fail(w, http.StatusBadRequest, "日期格式錯誤")
		return
	}
	var kind, industry string
	if err := s.S.DB.QueryRow(ctx, `SELECT kind,industry FROM instruments WHERE symbol=$1`, symbol).Scan(&kind, &industry); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			fail(w, http.StatusNotFound, "找不到這檔股票")
			return
		}
		s.dbError(w, err)
		return
	}
	s.cached(w, r, fmt.Sprintf("company:%s:%s:%d", symbol, date, s.S.CurrentRevision(ctx)), func() (any, error) {
		out := map[string]any{"symbol": symbol, "kind": kind, "industry": industry, "date": date, "applicable": kind == "stock", "note": companyNote, "profile": nil, "report": nil, "chains": []string{}}
		if kind != "stock" {
			return out, nil
		}
		var p companyProfile
		err := s.S.DB.QueryRow(ctx, `SELECT name,market,data_date::text,founded_on::text,listed_on::text,par_value,issued_shares,details,business,business_at FROM company_profiles WHERE symbol=$1`, symbol).
			Scan(&p.Name, &p.Market, &p.DataDate, &p.FoundedOn, &p.ListedOn, &p.ParValue, &p.IssuedShares, &p.Details, &p.Business, &p.BusinessAt)
		if err == nil {
			out["profile"] = p
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return nil, err
		}
		// The industry chain's own names (半導體：晶圓製造), as of the latest list.
		var chains []string
		if err = s.S.DB.QueryRow(ctx, `SELECT COALESCE(array_agg(name ORDER BY name),'{}') FROM (SELECT DISTINCT concat_ws('：',payload->>'industry',NULLIF(payload->>'sub_industry','')) name
  FROM dataset_records WHERE dataset='TaiwanStockIndustryChain' AND symbol=$1 AND date=(SELECT max(date) FROM dataset_records WHERE dataset='TaiwanStockIndustryChain' AND symbol=$1)) x WHERE name<>''`, symbol).Scan(&chains); err != nil {
			return nil, err
		}
		out["chains"] = chains
		inputs, err := valuation.Load(ctx, s.S.DB, symbol, date)
		if err != nil {
			return nil, err
		}
		out["report"] = valuation.Build(inputs, date)
		return out, nil
	})
}
