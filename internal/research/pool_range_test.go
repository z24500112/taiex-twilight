package research

import (
	"context"
	"encoding/json"
	"math/rand/v2"
	"sync"
	"testing"
)

// seedPoolStocks are the year of nine stocks these tests screen: with a
// suspension, days of odd lots only, confirmed days without trades, a day
// missing its price, a listing within the range, a delisting and a change of
// market; and a fund.
func seedPoolStocks(exec func(sql string, args ...any)) {
	exec(`INSERT INTO instruments(symbol,name,market,kind,listed_on,delisted_on) VALUES('1001','平順','twse','stock','2000-01-04',NULL),('1002','停牌','twse','stock','2000-01-04',NULL),
		('1003','零股日','tpex','stock','2000-01-04',NULL),('1004','無成交','tpex','stock','2000-01-04',NULL),('1005','缺價','twse','stock','2000-01-04',NULL),
		('1006','新上市','twse','stock','2025-09-01',NULL),('1007','下市','twse','stock','2000-01-04','2025-11-03'),('1008','轉上市','twse','stock','2000-01-04',NULL),('0099','基金','twse','etf','2000-01-04',NULL)`)
	exec(`INSERT INTO market_periods(symbol,market,from_date,to_date,source) VALUES('1008','tpex','2000-01-04','2025-08-31','test'),('1008','twse','2025-09-01',NULL,'test')`)
	exec(`INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2025-01-01'::date,'2025-12-31','1 day')d`)
	exec(`INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision)
		SELECT i.symbol,c.date,v,v*1.01,v*.99,v,vol,round(v*vol),round((v-lag(v) OVER (PARTITION BY i.symbol ORDER BY c.date))::numeric,2),CASE WHEN i.symbol IN ('1003','1004') THEN 'tpex' ELSE 'twse' END,'finmind',1
		FROM instruments i CROSS JOIN (SELECT date,row_number() OVER (ORDER BY date) n FROM calendar WHERE is_open) c
		CROSS JOIN LATERAL (SELECT round((100+12*sin(c.n/7.0+ascii(right(i.symbol,1)))+4*sin(c.n/2.3)+(hashtext(i.symbol||c.n)%100)/60.0)::numeric,2) v,
		 (1000000+(abs(hashtext(c.n||i.symbol))%3000)*1000)::bigint vol) x
		WHERE (i.symbol<>'1006' OR c.date>='2025-09-01') AND (i.symbol<>'1007' OR c.date<'2025-11-03')`)
	exec(`INSERT INTO institutional(symbol,date,trust_buy,trust_sell,foreign_buy,foreign_sell,dealer_buy,dealer_sell,source,revision)
		SELECT symbol,date,abs(hashtext('a'||symbol||date))%90000,abs(hashtext('b'||symbol||date))%90000,abs(hashtext('c'||symbol||date))%400000,abs(hashtext('d'||symbol||date))%400000,0,0,'test',1 FROM prices`)
	exec(`INSERT INTO shares(symbol,date,issued,source,revision) SELECT symbol,'2025-01-02',50000000,'test',1 FROM instruments`)
	exec(`DELETE FROM prices WHERE symbol='1002' AND date BETWEEN '2025-08-11' AND '2025-08-15'`)
	exec(`INSERT INTO instrument_events(symbol,kind,start_date,resume_date,observed_on,source,source_key,reason) VALUES('1002','suspension','2025-08-11','2025-08-18','2025-08-08','test','1002','test')`)
	// Odd lots only: shares traded, no price. No trade at all: a price
	// carried over, which every window counts and no indicator reads.
	exec(`UPDATE prices SET open=0,high=0,low=0,close=0,volume=300 WHERE symbol='1003' AND date IN ('2025-07-15','2025-08-20','2025-08-21','2025-10-14')`)
	exec(`UPDATE prices SET volume=0,amount=0 WHERE symbol='1004' AND date IN ('2025-07-15','2025-08-20','2025-08-21','2025-10-14')`)
	exec(`INSERT INTO raw_data(source,dataset,symbol,date,payload,revision) SELECT 'finmind','prices',symbol,date,jsonb_build_array(jsonb_build_object('stock_id',symbol,'date',date::text,'Trading_Volume',0,'Trading_money',0,'Trading_turnover',0)),1 FROM prices WHERE symbol='1004' AND volume=0`)
	exec(`DELETE FROM prices WHERE symbol='1005' AND date='2025-09-17'`)
	exec(`INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockMonthRevenue',i.symbol,m::date,'x',
		jsonb_build_object('revenue',1000+abs(hashtext(i.symbol||m::date))%500,'revenue_year',extract(year from m-interval '1 month'),'revenue_month',extract(month from m-interval '1 month')),1
		FROM instruments i CROSS JOIN generate_series('2024-02-01'::date,'2025-12-01','1 month') m WHERE i.kind='stock'`)
}

// A backtest's pool computes a stock's range once and answers from it the
// days it can prove; every day's answer is the one of the day screened alone,
// on random templates over stocks with a suspension, days of odd lots only,
// confirmed days without trades, a day missing its price, a listing within
// the range, a delisting and a change of market.
func TestPoolJudgeAnswersAsEachDayAlone(t *testing.T) {
	s := intradayStore(t)
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	seedPoolStocks(exec)

	base := ScreenDefinition{Markets: []string{"twse", "tpex"}, IncludeETF: true, Sort: Operand{Field: "amount"}}
	dates, err := ScreenDates(ctx, s, "2025-06-02", "2025-12-31")
	if err != nil {
		t.Fatal(err)
	}
	stocks := map[string]*poolStock{}
	for n, date := range dates {
		instruments, err := ScreenUniverse(ctx, s.DB, base, date, 0, nil)
		if err != nil {
			t.Fatal(err)
		}
		for _, inst := range instruments {
			p := stocks[inst.Symbol]
			if p == nil {
				p = &poolStock{}
				stocks[inst.Symbol] = p
			}
			if len(p.variants) == 0 || loadKey(p.variants[len(p.variants)-1]) != loadKey(inst) {
				p.variants = append(p.variants, inst)
			}
			p.days = append(p.days, poolDay{n, len(p.variants) - 1})
		}
	}
	if len(stocks) != 9 || len(stocks["1008"].variants) != 2 {
		t.Fatal("scope", len(stocks), len(stocks["1008"].variants))
	}

	rng := rand.New(rand.NewPCG(20261229, 1))
	pick := func(list ...string) string { return list[rng.IntN(len(list))] }
	leaf := func() Condition {
		var c Condition
		switch rng.IntN(6) {
		case 0:
			c = Condition{Op: pick("gte", "lt"), Left: Operand{Field: "amount"}, Right: Operand{Value: float64(100+rng.IntN(250)) * 1e6}}
		case 1:
			c = Condition{Op: pick("gt", "lt", "cross_up", "cross_down"), Left: Operand{Field: "close"}, Right: Operand{Field: "sma", Period: []int{5, 10, 20, 60}[rng.IntN(4)]}}
		case 2:
			c = Condition{Op: pick("gt", "lt"), Left: Operand{Field: pick("foreign_net_lots5", "trust_net_lots10", "foreign_net_lots20")}, Right: Operand{Value: 0.}}
		case 3:
			c = Condition{Op: pick("gt", "lt"), Left: Operand{Field: pick("volume_ratio", "volume_sma5_pct")}, Right: Operand{Value: 1.}}
		case 4:
			c = Condition{Op: pick("gt", "lt"), Left: Operand{Field: "revenue_yoy"}, Right: Operand{Value: float64(rng.IntN(20)-10) / 100}}
		default:
			c = Condition{Op: pick("gt", "lt"), Left: Operand{Field: pick("change_rate", "ma20_slope", "boll_position", "bandwidth", "amplitude")}, Right: Operand{Value: 0.}}
		}
		if c.Left.Field != "revenue_yoy" {
			c.Left.Lag = max(0, rng.IntN(6)-3)
			if rng.IntN(4) == 0 {
				c.Left.Aggregate, c.Left.Window = pick("min", "max", "mean", "sum"), 2+rng.IntN(5)
			}
		}
		switch rng.IntN(6) {
		case 0:
			c = Condition{Op: "count", Window: 5, Count: 1 + rng.IntN(5), Children: []Condition{c}}
		case 1:
			c = Condition{Op: "not", Children: []Condition{c}}
		}
		return c
	}
	var mu sync.Mutex
	proved, ruled, alone, answers := 0, 0, 0, map[any]int{}
	for template := range 30 {
		d := base
		d.Condition = Condition{Op: pick("and", "and", "or")}
		for range 1 + rng.IntN(3) {
			d.Condition.Children = append(d.Condition.Children, leaf())
		}
		raw, _ := json.Marshal(d)
		d = ScreenDefinition{}
		json.Unmarshal(raw, &d)
		if err := d.Validate(); err != nil {
			t.Fatal(err, string(raw))
		}
		if template%10 == 9 {
			// An average with a memory has no window to prove.
			d.Condition = Condition{Op: "and", Children: []Condition{d.Condition, {Op: "gt", Left: Operand{Field: "k"}, Right: Operand{Value: 50.}}}}
		}
		var wg sync.WaitGroup
		for symbol, stock := range stocks {
			wg.Add(1)
			go func() {
				defer wg.Done()
				judge := newPoolJudge(s, d, EngineVersion, symbol, dates, stock)
				loader := NewScreenLoader(s, symbol, dates[stock.days[len(stock.days)-1].date])
				for n, day := range stock.days {
					if n%4 != template%4 {
						continue
					}
					date, inst := dates[day.date], stock.variants[day.variant]
					got, err := judge.status(ctx, inst, date)
					if err != nil {
						t.Error(err)
						return
					}
					input, err := loader.Load(ctx, judge.definition, inst, date, EngineVersion)
					if err != nil {
						t.Error(err)
						return
					}
					want := ScreenEvaluate(d, input, date)["status"]
					if got != want {
						t.Errorf("%s on %s: the range answers %v, the day alone %v\n%s", symbol, date, got, want, raw)
						return
					}
					mu.Lock()
					answers[want]++
					if r := judge.ranges[loadKey(inst)]; r == nil {
						alone++
					} else if i := r.at[date]; r.window(i, judge.lookback) {
						proved++
					} else if dayRulesOut(d.Condition, r.bars, i) {
						ruled++
					} else {
						alone++
					}
					mu.Unlock()
				}
			}()
		}
		wg.Wait()
	}
	t.Logf("proved by the range %d, ruled out by the day %d, screened alone %d; %v", proved, ruled, alone, answers)
	if proved < 3000 || ruled < 20 || alone < 1000 || answers["matched"] < 500 || answers["unmatched"] < 500 || answers["unknown"] < 50 {
		t.Fatal("too few of a kind to prove anything", proved, ruled, alone, answers)
	}
}
