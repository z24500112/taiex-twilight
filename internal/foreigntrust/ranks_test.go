package foreigntrust

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"twstock/internal/store"
)

func testStore(t *testing.T) *store.Store {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	ctx := context.Background()
	admin, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	schema := fmt.Sprintf("twstock_foreigntrust_test_%d", time.Now().UnixNano())
	quoted := pgx.Identifier{schema}.Sanitize()
	if _, err = admin.Exec(ctx, "CREATE SCHEMA "+quoted); err != nil {
		t.Fatal(err)
	}
	u, _ := url.Parse(dsn)
	q := u.Query()
	q.Set("search_path", schema)
	u.RawQuery = q.Encode()
	s, err := store.Open(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.DB.Close(); admin.Exec(ctx, "DROP SCHEMA "+quoted+" CASCADE"); admin.Close() })
	return s
}

type rankRow struct {
	lots, rank *int64
	ratio      *float64
}

// The market days of the fixture: the first seven open days from First, with
// a weekend between the fifth and the sixth.
var fixtureDays = []string{"2021-08-02", "2021-08-03", "2021-08-04", "2021-08-05", "2021-08-06", "2021-08-09", "2021-08-10"}

func seed(t *testing.T, s *store.Store) {
	t.Helper()
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO instruments(symbol,name,market,kind) VALUES
 ('1111','甲','twse','stock'),('2222','乙','twse','stock'),('3333','丙','tpex','stock'),('4444','丁','tpex','stock'),
 ('0050','指數股票型基金','twse','etf'),('7777','興櫃','emerging','stock')`)
	// 甲 issues 100,000 lots; 乙 200,000 lots; 丙 50,000 lots; 丁 has no issued shares.
	exec(`INSERT INTO shares(symbol,date,issued,source,revision) VALUES
 ('1111','2021-07-01',100000000,'test',1),('2222','2021-07-01',200000000,'test',1),('3333','2021-07-01',50000000,'test',1),
 ('0050','2021-07-01',1000000000,'test',1),('7777','2021-07-01',10000000,'test',1)`)
	for _, day := range append([]string{"2021-07-29", "2021-07-30"}, fixtureDays...) {
		exec(`INSERT INTO calendar(market,date,is_open,source) VALUES('twse',$1,true,'test'),('tpex',$1,true,'test')`, day)
		for _, stock := range []struct{ symbol, market string }{{"1111", "twse"}, {"2222", "twse"}, {"3333", "tpex"}, {"4444", "tpex"}, {"0050", "twse"}, {"7777", "emerging"}} {
			// 丙 does not trade on 2021-08-04.
			if stock.symbol == "3333" && day == "2021-08-04" {
				continue
			}
			exec(`INSERT INTO prices(symbol,date,close,change,volume,market,source,revision) VALUES($1,$2,10,0,1000,$3,'test',1)`, stock.symbol, day, stock.market)
		}
	}
	exec(`INSERT INTO calendar(market,date,is_open,source) VALUES('twse','2021-08-07',false,'test'),('twse','2021-08-08',false,'test')`)
	for _, day := range append([]string{"2021-07-30"}, fixtureDays...) {
		// 甲: the foreign investors buy 1,500 lots and 999 shares and sell 999
		// shares, the trusts buy 500 lots: 2,000 whole lots a day, 2% of the capital.
		exec(`INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision)
 VALUES('1111',$1,1500999,999,500000,0,9000000,0,'test',1)`, day)
		// 丙: 600 lots a day, 1.2% of its capital; the ETF and the emerging stock buy more and are not ranked.
		exec(`INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision)
 VALUES('3333',$1,0,400000,1000000,0,0,0,'test',1),('0050',$1,900000000,0,0,0,0,0,'test',1),('7777',$1,9000000,0,0,0,0,0,'test',1),
 ('4444',$1,5000000,0,0,0,0,0,'test',1)`, day)
	}
	// 乙 sells 1,000 lots once; on its other days the institutions do not trade it.
	exec(`INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision)
 VALUES('2222','2021-08-03',0,600000,0,400000,0,0,'test',1)`)
}

func ranks(t *testing.T, s *store.Store, symbol, date string) map[int]rankRow {
	t.Helper()
	out := map[int]rankRow{}
	for _, n := range Periods {
		var r rankRow
		err := s.DB.QueryRow(context.Background(), fmt.Sprintf(`SELECT lots%d,rank%d,ratio%d FROM foreign_trust_ranks WHERE symbol=$1 AND date=$2::date`, n, n, n), symbol, date).Scan(&r.lots, &r.rank, &r.ratio)
		if err == pgx.ErrNoRows {
			return nil
		}
		if err != nil {
			t.Fatal(err)
		}
		out[n] = r
	}
	return out
}

func check(t *testing.T, s *store.Store, symbol, date string, period int, lots, rank int64, ratio float64) {
	t.Helper()
	r, ok := ranks(t, s, symbol, date)[period]
	if !ok || r.lots == nil || r.rank == nil || r.ratio == nil || *r.lots != lots || *r.rank != rank || *r.ratio != ratio {
		t.Fatalf("%s %s %d日: %v, want %d lots, rank %d, ratio %v", symbol, date, period, describe(r), lots, rank, ratio)
	}
}

func describe(r rankRow) string {
	text := func(v any) string {
		switch n := v.(type) {
		case *int64:
			if n != nil {
				return fmt.Sprint(*n)
			}
		case *float64:
			if n != nil {
				return fmt.Sprint(*n)
			}
		}
		return "none"
	}
	return fmt.Sprintf("%s lots, rank %s, ratio %s", text(r.lots), text(r.rank), text(r.ratio))
}

func TestRanksFollowTheFormula(t *testing.T) {
	s := testStore(t)
	seed(t, s)
	ctx := context.Background()
	if err := Refresh(ctx, s, "2021-07-01", "2021-08-10"); err != nil {
		t.Fatal(err)
	}
	// 2,000 lots of 100,000: 2%, the largest of the three ranked stocks.
	check(t, s, "1111", "2021-08-02", 1, 2000, 1, 0.02)
	check(t, s, "3333", "2021-08-02", 1, 600, 2, 0.012)
	// No institutions' row on a day they reported: nothing bought or sold.
	check(t, s, "2222", "2021-08-02", 1, 0, 3, 0)
	check(t, s, "2222", "2021-08-03", 1, -1000, 3, -0.005)
	// Nothing before First is counted, so the five-day period starts on the fifth day.
	if r := ranks(t, s, "1111", "2021-08-05"); r[5].ratio != nil || r[5].rank != nil || r[5].lots != nil || r[1].ratio == nil {
		t.Fatalf("2021-08-05: %s", describe(r[5]))
	}
	check(t, s, "1111", "2021-08-06", 5, 10000, 1, 0.1)
	check(t, s, "2222", "2021-08-06", 5, -1000, 3, -0.005)
	// 丙 did not trade on 2021-08-04: no row that day, four days in the period.
	if r := ranks(t, s, "3333", "2021-08-04"); r != nil {
		t.Fatalf("a stock without a price is ranked: %v", r)
	}
	check(t, s, "3333", "2021-08-06", 5, 2400, 2, 0.048)
	// The period is market days: 2021-08-10 counts back over the weekend to 2021-08-04.
	check(t, s, "2222", "2021-08-10", 5, 0, 3, 0)
	if r := ranks(t, s, "1111", "2021-08-10"); r[10].ratio != nil || r[20].ratio != nil {
		t.Fatalf("periods longer than the history: %s / %s", describe(r[10]), describe(r[20]))
	}
	// The ETF, the emerging stock and the stock without issued shares have no rows.
	for _, symbol := range []string{"0050", "7777", "4444"} {
		if r := ranks(t, s, symbol, "2021-08-06"); r != nil {
			t.Fatalf("%s is ranked: %v", symbol, r)
		}
	}
	if r := ranks(t, s, "1111", "2021-07-30"); r != nil {
		t.Fatalf("a day before %s is ranked", First)
	}
}

func TestSyncComputesChangedDaysAgain(t *testing.T) {
	s := testStore(t)
	seed(t, s)
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	// 2021-08-10 has only one exchange's rows so far.
	exec(`DELETE FROM institutional WHERE date='2021-08-10' AND symbol IN ('3333','4444')`)
	if err := Sync(ctx, s, "2021-08-10", time.Minute); err != nil {
		t.Fatal(err)
	}
	check(t, s, "1111", "2021-08-09", 5, 10000, 1, 0.1)
	if r := ranks(t, s, "1111", "2021-08-10"); r != nil {
		t.Fatalf("ranked with one exchange missing: %v", r)
	}
	var days int
	if err := s.DB.QueryRow(ctx, `SELECT count(*) FROM foreign_trust_rank_days`).Scan(&days); err != nil || days != len(fixtureDays) {
		t.Fatalf("days %d %v", days, err)
	}
	// Nothing changed: nothing is written again.
	var before time.Time
	s.DB.QueryRow(ctx, `SELECT max(computed_at) FROM foreign_trust_rank_days`).Scan(&before)
	if err := Sync(ctx, s, "2021-08-10", time.Minute); err != nil {
		t.Fatal(err)
	}
	var after time.Time
	s.DB.QueryRow(ctx, `SELECT max(computed_at) FROM foreign_trust_rank_days`).Scan(&after)
	if !after.Equal(before) {
		t.Fatalf("an unchanged day was computed again: %v -> %v", before, after)
	}
	// The other exchange's rows arrive, and an earlier day is corrected.
	exec(`INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision)
 VALUES('3333','2021-08-10',0,400000,1000000,0,0,0,'test',1)`)
	exec(`UPDATE institutional SET trust_buy=1500000,revision=2 WHERE symbol='1111' AND date='2021-08-06'`)
	if err := Sync(ctx, s, "2021-08-10", time.Minute); err != nil {
		t.Fatal(err)
	}
	check(t, s, "1111", "2021-08-06", 1, 3000, 1, 0.03)
	check(t, s, "1111", "2021-08-10", 5, 11000, 1, 0.11)
	check(t, s, "3333", "2021-08-10", 1, 600, 2, 0.012)
}

// The days before the latest ones are computed newest first, 60 at a time.
func TestSyncFillsTheHistory(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	if _, err := s.DB.Exec(ctx, `INSERT INTO calendar(market,date,is_open,source)
 SELECT 'twse',d::date,true,'test' FROM generate_series('2021-08-02'::date,'2022-03-31'::date,interval '1 day') d WHERE extract(isodow FROM d)<6`); err != nil {
		t.Fatal(err)
	}
	if err := Sync(ctx, s, "2022-03-31", time.Minute); err != nil {
		t.Fatal(err)
	}
	var days, open int
	if err := s.DB.QueryRow(ctx, `SELECT (SELECT count(*) FROM foreign_trust_rank_days),(SELECT count(DISTINCT date) FROM calendar WHERE is_open)`).Scan(&days, &open); err != nil || days != open || days < 150 {
		t.Fatalf("days %d of %d %v", days, open, err)
	}
}
