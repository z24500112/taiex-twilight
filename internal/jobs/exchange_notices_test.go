package jobs

import (
	"context"
	"encoding/json"
	"math"
	"testing"
	"time"

	"twstock/internal/disposition"
	"twstock/internal/provider"
	"twstock/internal/store"
)

// The exchanges' lists are read into their tables, the day again until the
// next morning, and the evening's candidates computed from them: 力特 3051
// on 2026-12-10 needs one more 第一款 day, which a close of 23.70 gives.
func TestExchangeNoticesAndTheEveningsCandidates(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind,industry) VALUES
 ('3051','力特','twse','stock','光電業'),('8155','博智','tpex','stock','電子零組件業')`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DB.Exec(ctx, `INSERT INTO calendar(market,date,is_open,source)
 SELECT 'all',d::date,true,'test' FROM generate_series('2026-08-03'::date,'2026-12-11'::date,interval '1 day') d WHERE extract(isodow FROM d)<6`); err != nil {
		t.Fatal(err)
	}
	// 17.50 until 12/01, then the exchange's closes.
	closes := map[string]float64{"2026-12-02": 17, "2026-12-03": 17.45, "2026-12-04": 19.15, "2026-12-07": 20.4, "2026-12-08": 22.4, "2026-12-09": 23.95, "2026-12-10": 24.6}
	if _, err := s.DB.Exec(ctx, `INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision)
 SELECT '3051',date,c,c,c,c,1000000,c*1000000,c-lag(c,1,c) OVER(ORDER BY date),'twse','test',1 FROM (
  SELECT date,COALESCE(($1::jsonb->>date::text)::float8,17.5) c FROM calendar WHERE market='all' AND date<='2026-12-10') x`, mustJSON(closes)); err != nil {
		t.Fatal(err)
	}
	// Nineteen unchanged stocks: the market's five-day average stays far
	// below 32 - 20.
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) SELECT (1100+n)::text,'平盤'||n,'twse','stock' FROM generate_series(1,19) n;
 INSERT INTO prices(symbol,date,close,volume,amount,change,market,source,revision)
 SELECT (1100+n)::text,date,50,1000,50000,0,'twse','test',1 FROM generate_series(1,19) n,calendar WHERE market='all' AND date BETWEEN '2026-12-01' AND '2026-12-10'`); err != nil {
		t.Fatal(err)
	}
	attention := []provider.AttentionNotice{
		{Market: "twse", Date: "2026-12-08", Symbol: "3051", Name: "力特", Clauses: []int{3, 4}, Description: "成交量放大﹝第三款﹞"},
		{Market: "twse", Date: "2026-12-09", Symbol: "3051", Name: "力特", Clauses: []int{1, 3, 4}, Description: "漲幅達32.76%﹝第一款﹞"},
		{Market: "twse", Date: "2026-12-10", Symbol: "3051", Name: "力特", Clauses: []int{1, 3, 4}, Description: "漲幅達38.32%﹝第一款﹞"},
		{Market: "twse", Date: "2026-12-10", Symbol: "033548", Name: "華通統一62購01", Clauses: []int{1}},
	}
	listDate := "2026-12-10"
	asked := map[string]int{}
	oldA, oldD, oldC := fetchAttention, fetchDispositions, fetchCandidates
	t.Cleanup(func() { fetchAttention, fetchDispositions, fetchCandidates = oldA, oldD, oldC })
	fetchAttention = func(_ context.Context, _ *provider.Official, market string, from, to time.Time) ([]provider.AttentionNotice, error) {
		asked["attention"]++
		if market == "twse" {
			return attention, nil
		}
		return nil, nil
	}
	fetchDispositions = func(_ context.Context, _ *provider.Official, market string, from, to time.Time) ([]provider.DispositionNotice, error) {
		asked["disposition"]++
		// The lists filter by the period: a day's announcements start later.
		if to.Sub(from) < 21*24*time.Hour {
			t.Errorf("dispositions of %s asked only to %s", from.Format(time.DateOnly), to.Format(time.DateOnly))
		}
		if market == "tpex" {
			return []provider.DispositionNotice{{Market: "tpex", Announced: "2026-12-10", Symbol: "8155", Name: "博智", Condition: "連續3個營業日",
				Measure: "第一次處置", Start: "2026-12-11", End: "2026-12-17", MatchMinutes: 2, Prepay: "partial"}}, nil
		}
		return nil, nil
	}
	fetchCandidates = func(_ context.Context, _ *provider.Official, market string) (string, []provider.DispositionCandidate, error) {
		asked["candidates"]++
		if market == "twse" {
			return listDate, []provider.DispositionCandidate{{Market: "twse", Date: listDate, Symbol: "3051", Name: "力特", Situation: "115年12月9日至115年12月10日連續二次"}}, nil
		}
		return listDate, nil, nil
	}
	tz := store.TaipeiNow().Location()
	now := time.Date(2026, 12, 10, 18, 0, 0, 0, tz)
	w := Worker{S: s}
	for range 3 {
		if err := w.syncExchangeNotices(ctx, now); err != nil {
			t.Fatal(err)
		}
	}
	var att, disp, cand, pending int
	s.DB.QueryRow(ctx, `SELECT (SELECT count(*) FROM exchange_attention),(SELECT count(*) FROM exchange_dispositions),
 (SELECT count(*) FROM exchange_disposition_candidates),(SELECT count(*) FROM exchange_notice_imports WHERE imported_at IS NULL)`).Scan(&att, &disp, &cand, &pending)
	// The warrant is not a listed stock here; each range keeps its own days.
	if att != 3 || disp != 1 || cand != 1 || pending != 0 {
		t.Fatal(att, disp, cand, pending, asked)
	}
	var months, days, finalToday int
	s.DB.QueryRow(ctx, `SELECT count(*) FILTER(WHERE end_date>start_date),count(*) FILTER(WHERE start_date=end_date),
 count(*) FILTER(WHERE start_date='2026-12-10' AND final) FROM exchange_notice_imports`).Scan(&months, &days, &finalToday)
	// 2021-06..2026-12 for two markets and two kinds; the day itself waits for
	// the next morning.
	if months != 67*4 || days < 10*4+6 || finalToday != 0 {
		t.Fatal(months, days, finalToday)
	}
	if err := disposition.Sync(ctx, s, now, 20*time.Second); err != nil {
		t.Fatal(err)
	}
	var routes []string
	var needsFirst, official bool
	var situation, level string
	var th []byte
	if err := s.DB.QueryRow(ctx, `SELECT routes,needs_first,official,situation,level,thresholds FROM disposition_watch WHERE date='2026-12-10' AND symbol='3051' AND version='v1'`).
		Scan(&routes, &needsFirst, &official, &situation, &level, &th); err != nil {
		t.Fatal(err)
	}
	var thresholds disposition.Thresholds
	json.Unmarshal(th, &thresholds)
	if len(routes) != 1 || routes[0] != disposition.RouteFirst3 || !needsFirst || !official || situation != "115年12月9日至115年12月10日連續二次" || level != "高" ||
		thresholds.Easiest == nil || thresholds.Easiest.Clause != 1 || thresholds.Easiest.Price != 23.7 || thresholds.Five != 35.68 {
		t.Fatal(routes, needsFirst, official, situation, level, string(th))
	}
	// The next evening's read of the day replaces it: the candidate list is
	// still the day before's, so the day's range waits.
	listDate = "2026-12-10"
	next := time.Date(2026, 12, 11, 17, 30, 0, 0, tz)
	if _, err := s.DB.Exec(ctx, `UPDATE exchange_notice_imports SET next_attempt=now()`); err != nil {
		t.Fatal(err)
	}
	if err := w.syncExchangeNotices(ctx, next); err == nil {
		t.Fatal("yesterday's candidate list is not today's")
	}
	var waiting string
	s.DB.QueryRow(ctx, `SELECT COALESCE(error,'') FROM exchange_notice_imports WHERE kind='candidates' AND start_date='2026-12-11' AND market='twse'`).Scan(&waiting)
	if waiting == "" {
		t.Fatal("the day's candidate range should wait")
	}
	var final bool
	s.DB.QueryRow(ctx, `SELECT bool_and(final) FROM exchange_notice_imports WHERE start_date='2026-12-10' AND end_date='2026-12-10'`).Scan(&final)
	if !final {
		t.Fatal("12/10 is not final on the evening of 12/11")
	}
	if math.IsNaN(thresholds.Reference) {
		t.Fatal(thresholds)
	}
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}
