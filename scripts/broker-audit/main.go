// Read-only reconciliation using the same ranking and research engines as the site.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/jackc/pgx/v5/pgxpool"
	"os"
	"twstock/internal/analysis"
	"twstock/internal/research"
	"twstock/internal/store"
)

func main() {
	ctx := context.Background()
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		url = os.Getenv("DATABASE_URL")
	}
	db, err := pgxpool.New(ctx, url)
	check(err)
	defer db.Close()
	s := &store.Store{DB: db}
	symbol, end := "3324", "2026-11-11"
	if len(os.Args) > 2 {
		symbol, end = os.Args[1], os.Args[2]
	}
	var kind, listed, market string
	check(db.QueryRow(ctx, `SELECT kind,COALESCE(listed_on::text,''),market FROM instruments WHERE symbol=$1`, symbol).Scan(&kind, &listed, &market))
	rows, err := s.JSON(ctx, `WITH dates AS (SELECT DISTINCT date FROM calendar WHERE is_open AND date<=$2 ORDER BY date DESC LIMIT 20)
 SELECT to_jsonb(t) FROM (SELECT d.date,p.date IS NOT NULL has_price,p.volume,
 (i.foreign_buy-i.foreign_sell) foreign_net,(i.trust_buy-i.trust_sell) trust_net,i.foreign_buy,i.foreign_sell,i.trust_buy,i.trust_sell,
 (b.top_buy-b.top_sell) broker_net,sh.issued issued_shares,sh.date shares_date,sh.source shares_source,
 greatest(COALESCE(p.revision,0),COALESCE(b.revision,0),COALESCE(i.revision,0),COALESCE(sh.revision,0)) revision
 FROM dates d LEFT JOIN prices p ON p.symbol=$1 AND p.date=d.date
 LEFT JOIN effective_broker_daily b ON b.symbol=$1 AND b.date=d.date
 LEFT JOIN institutional i ON i.symbol=$1 AND i.date=d.date
 LEFT JOIN LATERAL(SELECT * FROM shares WHERE symbol=$1 AND date<=d.date ORDER BY date DESC LIMIT 1)sh ON true ORDER BY d.date)t`, symbol, end)
	check(err)
	b, err := json.Marshal(rows)
	check(err)
	var days []analysis.ChipDay
	check(json.Unmarshal(b, &days))
	if len(days) == 0 {
		panic("no market dates")
	}
	branches, err := s.BranchDays(ctx, symbol, days[0].Date, end)
	check(err)
	appLots := []float64{471, 201, -238, 217}
	appVolume := []float64{4738, 24370, 52146, 84654}
	appConcentration := []float64{9.94, .82, -.46, .26}
	appCapital := []float64{.50, .21, -.25, .23}
	results := []any{}
	d := research.DefaultDefinition()
	d.Entry = research.Condition{Op: "or"}
	for _, actor := range []string{"foreign", "trust", "broker_interval"} {
		group := research.Condition{Op: "or"}
		for _, n := range []int{1, 5, 10, 20} {
			for _, metric := range []string{"lots", "capital"} {
				group.Children = append(group.Children, research.Condition{Op: "gte", Left: research.Operand{Field: fmt.Sprintf("%s_whole_%s%d", actor, metric, n)}, Right: research.Operand{Value: 0.}})
			}
		}
		d.Entry.Children = append(d.Entry.Children, group)
	}
	input, err := research.LoadScreenVersion(ctx, s, d, research.Instrument{Symbol: symbol, Kind: kind, Listed: listed, Market: market}, end, research.EngineVersion)
	check(err)
	chart := analysis.DeriveChipHistory(analysis.InstitutionDisplayDays(days, true, true), kind, listed)[len(days)-1]
	last := input.Daily[len(input.Daily)-1]
	wholeEvidence := map[string]any{}
	for j, n := range []int{1, 5, 10, 20} {
		broker := analysis.RankBrokerIntervalRounded(days, branches, kind, listed, len(days)-1, n, true)
		for actor, window := range map[string]analysis.ChipWindow{"foreign": chart.Foreign[j], "trust": chart.Trust[j], "broker_interval": broker.ChipWindow} {
			for _, metric := range []string{"lots", "capital"} {
				id := fmt.Sprintf("%s_whole_%s%d", actor, metric, n)
				expected := window.NetShares
				if metric == "capital" {
					expected = window.Ratio
				}
				var want any
				if expected != nil {
					v := *expected
					if metric == "lots" {
						v /= 1000
					}
					want = v
				}
				if last.Values[id] != want {
					panic(fmt.Sprintf("chart mismatch %s: %v / %v", id, last.Values[id], want))
				}
				wholeEvidence[id] = map[string]any{"value": last.Values[id], "chart_value": want, "info": last.FieldInfo[id]}
			}
		}
	}
	for j, n := range []int{1, 5, 10, 20} {
		r := analysis.RankBrokerInterval(days, branches, kind, listed, len(days)-1, n)
		var daily, floorVolume float64
		for _, day := range days[len(days)-n:] {
			if day.Broker != nil {
				daily += *day.Broker / 1000
			}
			if day.Volume != nil {
				floorVolume += float64(int64(*day.Volume / 1000))
			}
		}
		var lots any
		if r.NetShares != nil {
			lots = *r.NetShares / 1000
		}
		values := input.Daily[len(input.Daily)-1].Values
		results = append(results, map[string]any{"period": n, "interval": r, "interval_daily_lots": analysis.RankBrokerIntervalRounded(days, branches, kind, listed, len(days)-1, n, true), "net_lots": lots, "old_daily_lots": daily, "daily_truncated_volume_lots": floorVolume, "screenshot": screenshot(symbol, end, j, appLots, appVolume, appConcentration, appCapital), "research_lots": values[fmt.Sprintf("broker_interval_lots%d", n)], "research_capital_ratio": values[fmt.Sprintf("broker_interval_capital%d", n)]})
	}
	e := json.NewEncoder(os.Stdout)
	e.SetIndent("", "  ")
	check(e.Encode(map[string]any{"symbol": symbol, "end": end, "engine": research.EngineVersion, "complete_days": len(branches), "whole_conditions": wholeEvidence, "windows": results, "daily_evidence": rows, "branch_evidence": branches, "institution_exact": analysis.DeriveChipHistory(days, kind, listed)[len(days)-1], "institution_daily_lots": analysis.DeriveChipHistory(analysis.InstitutionDisplayDays(days, true, true), kind, listed)[len(days)-1], "definitions": []string{"https://www.cmoney.tw/notes/note-detail.aspx?nid=178342", "https://finmind.github.io/tutor/TaiwanMarket/Chip/"}}))
}
func check(err error) {
	if err != nil {
		panic(err)
	}
}

func screenshot(symbol, end string, j int, lots, volume, concentration, capital []float64) any {
	if symbol != "3324" || end != "2026-11-11" {
		return nil
	}
	return map[string]any{"net_lots": lots[j], "volume_lots": volume[j], "concentration_percent": concentration[j], "capital_percent": capital[j]}
}
