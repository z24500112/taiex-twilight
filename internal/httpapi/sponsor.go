package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"time"
	"twstock/internal/jobs"
	"twstock/internal/provider"
	"twstock/internal/store"
)

func (s *Server) testSponsor(ctx context.Context, c *provider.Client, paid bool, result map[string]any) {
	caps := map[string]any{}
	now := time.Now()
	record := func(id string, rows []map[string]any, e error) {
		status := "verified"
		message := "端點連線成功"
		if len(rows) == 0 {
			message = "端點可存取，查詢區間未回傳資料"
		}
		if e != nil {
			status = "error"
			message = e.Error()
			var pe *provider.Error
			if errors.As(e, &pe) {
				status = pe.Kind
			}
		}
		caps[id] = map[string]any{"status": status, "message": message, "rows": len(rows), "tested_at": now}
	}
	verified := false
	if paid && c.Token != "" {
		rows, e := c.Request(ctx, "taiwan_stock_tick_snapshot", url.Values{"data_id": {"2330", "001", "101"}})
		record("taiwan_stock_tick_snapshot", rows, e)
		verified = e == nil && result["paid_verified"] == true
		result["profile_notice"] = c.ProfileNotice
		for _, id := range []string{"TaiwanStockKBar", "TaiwanStockTradingDailyReport", "TaiwanStockPER"} {
			d, _ := provider.Lookup(id)
			rows, e := c.Dataset(ctx, d, "2330", "2025-10-27", "2025-10-27", "")
			record(id, rows, e)
		}
	}
	caps["TaiwanStockBrokerDailyConcentration"] = map[string]any{"status": map[bool]string{true: "verified", false: "unverified"}[result["paid_verified"] == true], "tested_at": now}
	var officialLimit int
	if usage, ok := result["usage"].(map[string]any); ok {
		if n := provider.N(usage, "limit"); n != nil {
			officialLimit = int(*n)
		}
		if n := provider.N(usage, "used"); n != nil {
			s.S.DB.Exec(ctx, `UPDATE provider_budget SET used=GREATEST(used,$1) WHERE id='finmind' AND hour=date_trunc('hour',now())`, int(*n))
		}
	}
	result["sponsor_verified"] = verified
	result["capabilities"] = caps
	if verified {
		result["message"] = "Sponsor 即時行情與主力連線成功；各資料集於實際下載時持續驗證"
	}
	b, _ := json.Marshal(caps)
	_, e := s.S.DB.Exec(ctx, `UPDATE providers SET capabilities=capabilities || $1::jsonb,official_limit=NULLIF($2,0),requests_per_hour=CASE WHEN $3 AND NOT sponsor_verified AND $2>0 THEN $2*9/10 ELSE requests_per_hour END,sponsor_verified=$3 WHERE id='finmind'`, b, officialLimit, verified)
	if e != nil {
		result["message"] = "連線測試完成但無法保存能力狀態"
		return
	}
	if verified {
		// Idempotent activation: new token tests cannot create duplicate five-year jobs.
		tx, e := s.S.DB.Begin(ctx)
		if e != nil {
			return
		}
		defer tx.Rollback(ctx)
		added, e := tx.Exec(ctx, `INSERT INTO settings(key,value) VALUES('sponsor-bootstrap','{}') ON CONFLICT DO NOTHING`)
		if e != nil || added.RowsAffected() == 0 {
			return
		}
		ids := []string{}
		for _, d := range provider.Catalog {
			if !d.OnDemand {
				ids = append(ids, d.ID)
			}
		}
		today := store.TaipeiNow()
		end := today.AddDate(0, 0, -1)
		if today.Hour() >= 21 {
			end = today
		}
		params, _ := json.Marshal(jobs.Params{Start: today.AddDate(-5, 0, 0).Format("2006-01-02"), End: end.Format("2006-01-02"), Datasets: ids})
		if _, e = tx.Exec(ctx, `INSERT INTO jobs(kind,params,message) VALUES('datasets',$1,'Sponsor 首次五年補抓：先近期，再完整歷史')`, params); e == nil {
			tx.Commit(ctx)
		}
	}
}
