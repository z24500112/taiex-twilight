package research

import (
	"context"
	"encoding/json"
	"fmt"
	"time"
	"twstock/internal/store"
)

// CheckScreenLoader loads real stocks on the open days up to end both ways:
// each date alone, as a single-day screen does, and with a ScreenLoader, as a
// run of those days does. It reports every difference, the time each way
// took and the size of the sources a result keeps. It only reads.
func CheckScreenLoader(ctx context.Context, s *store.Store, end string, days, stocks int) (map[string]any, error) {
	rows, err := s.DB.Query(ctx, `SELECT date::text FROM (SELECT DISTINCT date FROM calendar WHERE is_open AND date<=$1::date ORDER BY date DESC LIMIT $2) d ORDER BY date`, end, days)
	if err != nil {
		return nil, err
	}
	dates := []string{}
	for rows.Next() {
		var d string
		if err = rows.Scan(&d); err != nil {
			rows.Close()
			return nil, err
		}
		dates = append(dates, d)
	}
	rows.Close()
	if len(dates) == 0 {
		return nil, fmt.Errorf("%s 以前沒有交易日", end)
	}
	// A fixed spread of the stocks traded on the last day.
	list, err := s.JSON(ctx, `SELECT jsonb_build_object('symbol',i.symbol,'name',i.name,'market',i.market,'kind',i.kind,
		'listed',COALESCE(i.listed_on::text,''),'delisted',COALESCE(i.delisted_on::text,'')) FROM instruments i
		WHERE i.kind IN ('stock','etf') AND EXISTS(SELECT 1 FROM prices p WHERE p.symbol=i.symbol AND p.date=$1::date) ORDER BY md5(i.symbol) LIMIT $2`, dates[len(dates)-1], stocks)
	if err != nil {
		return nil, err
	}
	instruments := []Instrument{}
	for _, r := range list {
		var inst Instrument
		b, _ := json.Marshal(r)
		json.Unmarshal(b, &inst)
		instruments = append(instruments, inst)
	}
	all, finite := Condition{Op: "and"}, Condition{Op: "and"}
	recursive := map[string]bool{"ema": true, "k": true, "d": true, "dif": true, "osc": true, "macd_signal": true, "rsi": true, "atr": true,
		"foreign_days": true, "trust_days": true, "dealer_days": true, "broker_days": true}
	for _, f := range Fields {
		if !f.Implemented {
			continue
		}
		c := Condition{Op: "gt", Left: Operand{Field: f.ID}, Right: Operand{Value: 0.}}
		all.Children = append(all.Children, c)
		if !recursive[f.ID] {
			finite.Children = append(finite.Children, c)
		}
	}
	definitions := []struct {
		name      string
		condition Condition
	}{{"all_fields", all}, {"finite_fields", finite}, {"close", Condition{Op: "gt", Left: Operand{Field: "close"}, Right: Operand{Value: 0.}}}}
	report := map[string]any{"from": dates[0], "to": dates[len(dates)-1], "days": len(dates), "stocks": len(instruments)}
	mismatches := 0
	for _, def := range definitions {
		screen := DefaultScreen()
		screen.Condition = def.condition
		d := screen.Research()
		var alone, run time.Duration
		var whole, summary int
		compared := 0
		found := []string{}
		for n, inst := range instruments {
			byDate := make([][]byte, len(dates))
			readAlone := func() error {
				start := time.Now()
				for i, date := range dates {
					in, err := LoadScreenVersion(ctx, s, d, inst, date, EngineVersion)
					if err != nil {
						return err
					}
					byDate[i], _ = json.Marshal(in)
					if i == len(dates)-1 {
						b, _ := json.Marshal(in.Sources)
						c, _ := json.Marshal(summarizeSources(in.Sources))
						whole, summary = whole+len(b), summary+len(c)
					}
				}
				alone += time.Since(start)
				return nil
			}
			fromRun := make([][]byte, len(dates))
			readRun := func() error {
				start := time.Now()
				loader := NewScreenLoader(s, inst.Symbol, dates[len(dates)-1])
				for i, date := range dates {
					in, err := loader.Load(ctx, d, inst, date, EngineVersion)
					if err != nil {
						return err
					}
					fromRun[i], _ = json.Marshal(in)
				}
				run += time.Since(start)
				return nil
			}
			// Alternate which way reads first, so neither always finds the
			// database's cache warm.
			first, second := readAlone, readRun
			if n%2 == 1 {
				first, second = readRun, readAlone
			}
			if err := first(); err != nil {
				return nil, fmt.Errorf("%s %s：%w", def.name, inst.Symbol, err)
			}
			if err := second(); err != nil {
				return nil, fmt.Errorf("%s %s：%w", def.name, inst.Symbol, err)
			}
			for i := range dates {
				compared++
				if string(byDate[i]) != string(fromRun[i]) {
					mismatches++
					if len(found) < 10 {
						found = append(found, fmt.Sprintf("%s %s %s", inst.Symbol, dates[i], jsonDifference(byDate[i], fromRun[i])))
					}
				}
			}
		}
		report[def.name] = map[string]any{"compared": compared, "mismatches": found, "alone_seconds": alone.Seconds(), "run_seconds": run.Seconds(),
			"last_day_sources_bytes": whole, "last_day_summary_bytes": summary}
	}
	report["mismatches"] = mismatches
	return report, nil
}

// jsonDifference is the path of the first value two JSON documents differ in.
func jsonDifference(a, b []byte) string {
	var x, y any
	json.Unmarshal(a, &x)
	json.Unmarshal(b, &y)
	var walk func(path string, x, y any) string
	walk = func(path string, x, y any) string {
		switch xv := x.(type) {
		case map[string]any:
			yv, ok := y.(map[string]any)
			if !ok {
				return path
			}
			for k := range xv {
				if p := walk(path+"."+k, xv[k], yv[k]); p != "" {
					return p
				}
			}
			for k := range yv {
				if _, ok := xv[k]; !ok {
					return path + "." + k
				}
			}
		case []any:
			yv, ok := y.([]any)
			if !ok || len(xv) != len(yv) {
				return fmt.Sprintf("%s（長度 %d／%d）", path, len(xv), len(yv))
			}
			for i := range xv {
				if p := walk(fmt.Sprintf("%s[%d]", path, i), xv[i], yv[i]); p != "" {
					return p
				}
			}
		default:
			if fmt.Sprint(x) != fmt.Sprint(y) {
				return path
			}
		}
		return ""
	}
	return walk("", x, y)
}
