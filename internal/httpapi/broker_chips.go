package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/analysis"
)

// BrokerChipsVersion names the stock page's 籌碼 tab (2026-12-17), copied
// from the user's broker app:
//   - the window's top 15 net buyers and sellers, each day's buying and
//     selling first floored to whole lots, then summed and ranked over the
//     window (analysis.RankBrokerIntervalRounded with whole lots, the
//     site's 整張累計). On 7717 2026-12-16 this gives the app's 165 of 5212
//     lots over one day and 967 of 15665 over five;
//   - 券商 sums a broker's branches (named 凱基-台北 in the exchange's
//     broker list) before the floor, and re-ranks only the lists: the
//     summary stays the branches', as in the app. On 7717 2026-12-16, 13 of
//     the app's 16 brokers match; 元大, 統一 and 國票 group differently there;
//   - 均價 is a buyer's average buying price, a seller's average selling
//     price, over the window's price-level reports, odd lots included. Over
//     one day it matches the app to the cent; over several days the app
//     weighs its days in a way not reproduced (7717 5 days: 721.51 here,
//     722.11 there);
//   - 主力動向 is 大買 at 籌碼集中 of 5% or more, 大賣 at −5% or less.
const BrokerChipsVersion = "broker-chips-v1"

const brokerChipsDirection = 0.05

type brokerChipRow struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	Lots     float64  `json:"lots"`
	AvgPrice *float64 `json:"avg_price"`
}

// brokerNameCache holds the exchange's broker list, by branch code: it
// changes a few times a year.
type brokerNameCache struct {
	mu    sync.Mutex
	at    time.Time
	names map[string]string
}

func (s *Server) brokerNames(ctx context.Context) (map[string]string, error) {
	c := &s.brokerNameList
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.names != nil && time.Since(c.at) < 6*time.Hour {
		return c.names, nil
	}
	rows, err := s.S.DB.Query(ctx, `SELECT DISTINCT ON (payload->>'securities_trader_id') payload->>'securities_trader_id',payload->>'securities_trader'
 FROM dataset_records WHERE dataset='TaiwanSecuritiesTraderInfo' AND payload->>'securities_trader_id'<>'' AND payload->>'securities_trader'<>''
 ORDER BY payload->>'securities_trader_id',fetched_at DESC,revision DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	names := map[string]string{}
	for rows.Next() {
		var id, name string
		if err = rows.Scan(&id, &name); err != nil {
			return nil, err
		}
		names[id] = name
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	c.names, c.at = names, time.Now()
	return names, nil
}

// brokerFirm is the broker a branch belongs to: the exchange's list names a
// branch 凱基-台北 and the head office 凱基.
func brokerFirm(name string) string {
	firm, _, _ := strings.Cut(name, "-")
	return strings.TrimSpace(firm)
}

func brokerChipsDirectionLabel(concentration *float64) string {
	switch {
	case concentration == nil:
		return ""
	case *concentration >= brokerChipsDirection:
		return "大買"
	case *concentration <= -brokerChipsDirection:
		return "大賣"
	}
	return "中立"
}

func (s *Server) brokerChips(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	symbol := r.PathValue("symbol")
	end := r.URL.Query().Get("end")
	if end == "" {
		end, _, _ = s.selection(ctx, r)
	}
	if !analysis.ValidDate(end) {
		fail(w, 400, "請提供有效的截止日期")
		return
	}
	n, _ := strconv.Atoi(r.URL.Query().Get("period"))
	if !slices.Contains(chartChipPeriods, n) {
		fail(w, 400, "期間僅支援1、5、10、20、30日")
		return
	}
	group := r.URL.Query().Get("group")
	if group == "" {
		group = "branch"
	}
	if group != "branch" && group != "firm" {
		fail(w, 400, "只支援分點或券商")
		return
	}
	var kind, listed string
	err := s.S.DB.QueryRow(ctx, `SELECT kind,COALESCE(listed_on::text,'') FROM instruments WHERE symbol=$1`, symbol).Scan(&kind, &listed)
	if errors.Is(err, pgx.ErrNoRows) {
		fail(w, 404, "找不到標的")
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	rows, err := s.S.JSON(ctx, chipDaysSQL, symbol, end)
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
	last := len(days) - 1
	out := map[string]any{"symbol": symbol, "end": end, "period": n, "group": group, "algorithm": BrokerChipsVersion,
		"buyers": []brokerChipRow{}, "sellers": []brokerChipRow{}, "missing_dates": []string{}}
	if last < 0 || days[last].Date != end {
		out["status"], out["missing_dates"] = "missing_data", []string{end}
		write(w, 200, out)
		return
	}
	start := max(0, last-n+1)
	branches, err := s.S.BranchDays(ctx, symbol, days[start].Date, end)
	if err != nil {
		s.dbError(w, err)
		return
	}
	names, err := s.brokerNames(ctx)
	if err != nil {
		s.dbError(w, err)
		return
	}
	display := func(id, name string) string {
		if listed, ok := names[id]; ok {
			return listed
		}
		return name
	}
	// The summary is always the branches' (the app shows the same 籌碼集中
	// under 分點 and 券商); 券商 re-ranks the lists on the brokers' sums.
	var revisions []string
	lists := branches
	if group == "firm" {
		lists = map[string]analysis.BranchDay{}
	}
	for date, day := range branches {
		firm := day
		firm.Branches = make([]analysis.BranchNet, len(day.Branches))
		for k, b := range day.Branches {
			firm.Branches[k] = b
			firm.Branches[k].ID = brokerFirm(display(b.ID, b.Name))
			firm.Branches[k].Name = firm.Branches[k].ID
			day.Branches[k].Name = display(b.ID, b.Name)
		}
		branches[date] = day
		if group == "firm" {
			lists[date] = firm
		}
		revisions = append(revisions, date+":"+strconv.FormatInt(day.Revision, 10))
	}
	key := func(id, name string) string {
		if group == "firm" {
			return brokerFirm(display(id, name))
		}
		return id
	}
	slices.Sort(revisions)
	fingerprint := fmt.Sprintf("%x", sha256.Sum256(append(encoded, []byte(strings.Join(revisions, ",")+kind+listed+strconv.Itoa(len(names)))...)))
	s.cached(w, r, "broker-chips:"+BrokerChipsVersion+":"+symbol+":"+end+":"+strconv.Itoa(n)+":"+group+":"+fingerprint, func() (any, error) {
		rank := analysis.RankBrokerIntervalRounded(days, branches, kind, listed, last, n, true)
		ranked := rank
		if group == "firm" {
			ranked = analysis.RankBrokerIntervalRounded(days, lists, kind, listed, last, n, true)
		}
		out["status"], out["from"], out["to"], out["missing_dates"] = rank.Status, rank.From, rank.To, rank.MissingDates
		out["issued"], out["shares_date"], out["shares_source"] = rank.Issued, rank.SharesDate, rank.SharesSource
		out["volume_lots"], out["net_lots"], out["concentration"] = nil, nil, rank.Concentration
		if rank.Volume != nil {
			out["volume_lots"] = *rank.Volume / 1000
		}
		if rank.NetShares != nil {
			out["net_lots"] = *rank.NetShares / 1000
		}
		out["direction"] = brokerChipsDirectionLabel(rank.Concentration)
		// The broker app's share count: the depository's holder table of the
		// week before the latest, rounded to 100 lots (as the 籌碼分布 tab).
		var appIssued *float64
		var appDate *string
		if err := s.S.DB.QueryRow(ctx, `SELECT round((payload->>'unit')::numeric/100000)*100000,date::text FROM dataset_records
 WHERE dataset='TaiwanStockHoldingSharesPer' AND symbol=$1 AND date<=$2::date-7 AND date>$2::date-28 AND payload->>'HoldingSharesLevel'='total'
 ORDER BY date DESC,revision DESC LIMIT 1`, symbol, end).Scan(&appIssued, &appDate); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return nil, err
		}
		if appIssued == nil && rank.Issued != nil {
			v := float64(int64(*rank.Issued/100000+0.5)) * 100000
			appIssued, appDate = &v, rank.SharesDate
		}
		out["app_issued"], out["app_shares_date"] = appIssued, appDate
		var updated *time.Time
		if rank.From != "" {
			if err := s.S.DB.QueryRow(ctx, `SELECT max(fetched_at) FROM effective_broker_branch_days WHERE symbol=$1 AND date BETWEEN $2::date AND $3::date`, symbol, rank.From, rank.To).Scan(&updated); err != nil {
				return nil, err
			}
		}
		out["updated_at"] = updated
		if len(ranked.Buyers)+len(ranked.Sellers) == 0 {
			return out, nil
		}
		// Average prices from the price-level reports of the window.
		type amounts struct{ buy, buyShares, sell, sellShares float64 }
		wanted := map[string]*amounts{}
		for _, b := range append(append([]analysis.BranchNet{}, ranked.Buyers...), ranked.Sellers...) {
			wanted[b.ID] = &amounts{}
		}
		for _, day := range days[start : last+1] {
			if !branches[day.Date].Complete {
				continue
			}
			raw, err := s.S.BranchRaw(ctx, symbol, day.Date)
			if errors.Is(err, pgx.ErrNoRows) {
				continue
			}
			if err != nil {
				return nil, err
			}
			for _, row := range raw {
				id, _ := row["securities_trader_id"].(string)
				name, _ := row["securities_trader"].(string)
				a := wanted[key(id, name)]
				price, _ := row["price"].(float64)
				if a == nil || price <= 0 {
					continue
				}
				buy, _ := row["buy"].(float64)
				sell, _ := row["sell"].(float64)
				a.buy += buy * price
				a.buyShares += buy
				a.sell += sell * price
				a.sellShares += sell
			}
		}
		list := func(from []analysis.BranchNet, buyers bool) []brokerChipRow {
			rows := []brokerChipRow{}
			for _, b := range from {
				row := brokerChipRow{ID: b.ID, Name: b.Name, Lots: b.Net / 1000}
				if a := wanted[b.ID]; a != nil {
					if buyers && a.buyShares > 0 {
						v := a.buy / a.buyShares
						row.AvgPrice = &v
					} else if !buyers && a.sellShares > 0 {
						v := a.sell / a.sellShares
						row.AvgPrice = &v
					}
				}
				rows = append(rows, row)
			}
			return rows
		}
		out["buyers"], out["sellers"] = list(ranked.Buyers, true), list(ranked.Sellers, false)
		return out, nil
	})
}
