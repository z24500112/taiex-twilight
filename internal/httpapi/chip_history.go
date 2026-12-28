package httpapi

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"time"
	"twstock/internal/analysis"
	"twstock/internal/store"
)

var chartChipPeriods = []int{1, 5, 10, 20, 30}

// chipDaysSQL reads each market session up to $2 with the stock's price,
// institutional and top-15 broker totals and the shares in effect, with
// twenty-nine earlier sessions for warm-up, missing rows included. The broker
// days are asked for by $1 itself: by the price's symbol, every day without
// trades of the market was read (1.3 s for 8926, now 0.03 s).
const chipDaysSQL = store.ChipCalendarSQL + `
	SELECT to_jsonb(t) FROM (SELECT d.date,p.date IS NOT NULL has_price,p.volume,
	(i.foreign_buy-i.foreign_sell) foreign_net,(i.trust_buy-i.trust_sell) trust_net,(b.top_buy-b.top_sell) broker_net,
	i.foreign_buy,i.foreign_sell,i.trust_buy,i.trust_sell,
	sh.issued issued_shares,sh.date shares_date,sh.source shares_source,i.source institution_source,b.source broker_source,
	COALESCE(b.confirmed_no_trades,false) confirmed_no_trades,
	greatest(COALESCE(p.revision,0),COALESCE(i.revision,0),COALESCE(b.revision,0),COALESCE(sh.revision,0)) revision
	FROM dates d LEFT JOIN prices p ON p.symbol=$1 AND p.date=d.date
	LEFT JOIN institutional i ON i.symbol=$1 AND i.date=p.date
	LEFT JOIN effective_broker_daily b ON b.symbol=$1 AND b.date=p.date
	LEFT JOIN LATERAL(SELECT * FROM shares WHERE symbol=$1 AND date<=d.date ORDER BY date DESC LIMIT 1) sh ON true
	ORDER BY d.date)t`

func (s *Server) chipHistory(w http.ResponseWriter, r *http.Request) {
	end := r.URL.Query().Get("end")
	if end == "" {
		end, _, _ = s.selection(r.Context(), r)
	}
	if !analysis.ValidDate(end) {
		fail(w, 400, "請提供有效的截止日期")
		return
	}
	symbol := r.PathValue("symbol")
	method := r.URL.Query().Get("algorithm")
	foreignRounding, trustRounding := r.URL.Query().Get("foreign_rounding"), r.URL.Query().Get("trust_rounding")
	brokerRounding := r.URL.Query().Get("broker_rounding")
	if brokerRounding == "" {
		brokerRounding = "exact"
	}
	if foreignRounding == "" {
		foreignRounding = "exact"
	}
	if trustRounding == "" {
		trustRounding = "exact"
	}
	for _, mode := range []string{foreignRounding, trustRounding, brokerRounding} {
		if mode != "exact" && mode != "daily_lots" {
			fail(w, 400, "籌碼顯示口徑僅支援原始股數精算或每日整張累計")
			return
		}
	}
	if method != "" && method != "daily" && method != "interval" {
		fail(w, 400, "不支援的主力算法")
		return
	}
	detailRequest := r.PathValue("detail") == "ranking"
	if r.PathValue("detail") != "" && !detailRequest {
		fail(w, 404, "找不到明細")
		return
	}
	n, _ := strconv.Atoi(r.URL.Query().Get("period"))
	if detailRequest && !slices.Contains(chartChipPeriods, n) {
		fail(w, 400, "期間僅支援1、5、10、20、30日")
		return
	}
	if detailRequest {
		method = "interval"
	}
	if brokerRounding == "daily_lots" && method != "interval" {
		fail(w, 400, "主力每日整張累計須搭配區間重新排名；每日排名累加保留原始股數")
		return
	}
	info, err := s.S.JSON(r.Context(), `SELECT jsonb_build_object('kind',kind,'listed_on',COALESCE(listed_on::text,'')) FROM instruments WHERE symbol=$1`, symbol)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if len(info) == 0 {
		fail(w, 404, "找不到標的")
		return
	}
	// Include twenty-nine earlier market sessions for warm-up, including missing rows.
	rows, err := s.S.JSON(r.Context(), chipDaysSQL, symbol, end)
	if err != nil {
		s.dbError(w, err)
		return
	}
	encoded, err := json.Marshal(rows)
	if err != nil {
		s.dbError(w, err)
		return
	}
	var days []analysis.ChipDay
	if err = json.Unmarshal(encoded, &days); err != nil {
		s.dbError(w, err)
		return
	}
	first := 0
	if detailRequest {
		first = max(0, len(days)-n)
	}
	if len(days) > 0 {
		revisions, err := s.S.BranchRevisions(r.Context(), symbol, days[first].Date, end)
		if err != nil {
			s.dbError(w, err)
			return
		}
		encoded = append(encoded, revisions...)
	}
	kind, listed := info[0]["kind"].(string), info[0]["listed_on"].(string)
	// Complete aligned inputs detect deletions, withdrawn zero-trade evidence and
	// calendar changes even when max(revision) happens to stay unchanged. The
	// branches count by their days' revisions and are read only when the answer
	// has to be made: five years of them take seconds.
	fingerprint := fmt.Sprintf("%x", sha256.Sum256(append(encoded, []byte(kind+listed)...)))
	s.cachedAs(w, r, "chip-history-v5:"+analysis.ChipHistoryVersion+":"+analysis.InstitutionLotVersion+":"+analysis.BrokerIntervalLotVersion+":"+foreignRounding+":"+trustRounding+":"+brokerRounding+":"+method+":"+strconv.Itoa(n)+":"+strconv.FormatBool(detailRequest)+":"+symbol+":"+end+":"+fingerprint, 10*time.Minute, func() (any, error) {
		branches := map[string]analysis.BranchDay{}
		var counts map[string]*analysis.BrokerBranchCounts
		if len(days) > 0 {
			var err error
			if method == "interval" {
				branches, err = s.S.BranchDays(r.Context(), symbol, days[first].Date, end)
			} else {
				counts, err = s.S.DailyBranchCounts(r.Context(), symbol, days[0].Date, end)
			}
			if err != nil {
				return nil, err
			}
		}
		if detailRequest {
			i := len(days) - 1
			if i < 0 || days[i].Date != end {
				missing := analysis.RankBrokerIntervalRounded(nil, nil, kind, listed, -1, n, brokerRounding == "daily_lots")
				missing.Status, missing.To = "missing_data", end
				missing.MissingDates = []string{end}
				return missing, nil
			}
			return analysis.RankBrokerIntervalRounded(days, branches, kind, listed, i, n, brokerRounding == "daily_lots"), nil
		}
		items := analysis.DeriveChipHistoryPeriods(analysis.InstitutionDisplayDays(days, foreignRounding == "daily_lots", trustRounding == "daily_lots"), kind, listed, chartChipPeriods)
		algorithm := analysis.ChipHistoryVersion
		if method == "interval" {
			algorithm = analysis.BrokerIntervalVersion
			if brokerRounding == "daily_lots" {
				algorithm = analysis.BrokerIntervalLotVersion
			}
			// Every day's windows at once: equal to ranking each day and period
			// alone, and many times faster over a whole history.
			series := analysis.RankBrokerIntervalSeries(days, branches, kind, listed, chartChipPeriods, brokerRounding == "daily_lots")
			for i := range items {
				items[i].Broker = []analysis.ChipWindow{}
				for k := range chartChipPeriods {
					items[i].Broker = append(items[i].Broker, series[i][k].ChipWindow)
				}
			}
		}
		first := len(days)
		var revision int64
		for i, d := range days {
			if d.HasPrice && first == len(days) {
				first = i
			}
			revision = max(revision, d.Revision)
			c := counts[d.Date]
			if method == "interval" {
				c = branches[d.Date].Counts()
				revision = max(revision, branches[d.Date].Revision)
			}
			if c == nil && d.ConfirmedNoTrades {
				c = analysis.NewBrokerBranchCounts(0, 0, d.Revision)
			}
			if c != nil {
				revision = max(revision, c.Revision)
			}
			items[i].BranchCounts = c
		}
		items = items[first:]
		versions := map[string]string{"exact": analysis.ChipHistoryVersion, "daily_lots": analysis.InstitutionLotVersion}
		return map[string]any{"symbol": symbol, "end": end, "kind": kind, "items": items, "algorithm": algorithm, "broker_rounding": brokerRounding, "revision": revision, "data_version": fingerprint,
			"institution_rounding": map[string]string{"foreign": foreignRounding, "trust": trustRounding}, "institution_algorithms": map[string]string{"foreign": versions[foreignRounding], "trust": versions[trustRounding]}}, nil
	})
}
