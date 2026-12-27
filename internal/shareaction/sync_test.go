package shareaction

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
	schema := fmt.Sprintf("twstock_shareaction_test_%d", time.Now().UnixNano())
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

// seedArima is 8101 of 2024, with the exchange's counts and reference prices.
func seedArima(t *testing.T, s *store.Store) {
	t.Helper()
	ctx := context.Background()
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('8101','華冠','twse','stock'),('2330','台積電','twse','stock');
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d::date,extract(isodow FROM d)<6,'test' FROM generate_series('2024-08-01'::date,'2024-12-31'::date,'1 day') d ON CONFLICT DO NOTHING;
		INSERT INTO prices(symbol,date,close,volume,market,source,revision) VALUES
		 ('8101','2024-08-20',2.11,1000,'twse','test',1),('8101','2024-08-21',1.9,1000,'twse','test',1),('8101','2024-11-19',10.45,1000,'twse','test',1),('8101','2024-11-20',11.45,1000,'twse','test',1),
		 ('2330','2024-11-18',1000,1000,'twse','test',1),('2330','2024-11-19',1010,1000,'twse','test',1);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		 ('TaiwanStockPriceLimit','8101','2024-08-20','0','{"reference_price":2.34,"limit_up":2.57,"limit_down":2.11}',1),
		 ('TaiwanStockPriceLimit','8101','2024-08-21','0','{"reference_price":2.11,"limit_up":2.32,"limit_down":1.9}',1),
		 ('TaiwanStockPriceLimit','8101','2024-11-19','0','{"reference_price":9.5,"limit_up":10.45,"limit_down":8.55}',1),
		 ('TaiwanStockPriceLimit','2330','2024-11-19','0','{"reference_price":1000,"limit_up":1100,"limit_down":900}',1),
		 ('TaiwanStockShareholding','8101','2024-08-20','0','{"NumberOfSharesIssued":72831078}',1),
		 ('TaiwanStockShareholding','8101','2024-09-12','0','{"NumberOfSharesIssued":72831078}',1),
		 ('TaiwanStockShareholding','8101','2024-09-13','0','{"NumberOfSharesIssued":14566216}',1),
		 ('TaiwanStockBalanceSheet','8101','2024-06-30','OrdinaryShare','{"type":"OrdinaryShare","value":728311000}',1)`); err != nil {
		t.Fatal(err)
	}
}

func reductionsOf(t *testing.T, s *store.Store) (days, checks string) {
	t.Helper()
	if err := s.DB.QueryRow(context.Background(), `SELECT COALESCE((SELECT string_agg(symbol||' '||date||' '||(payload->>'ClosingPriceonTheLastTradingDay')||' '||(payload->>'PostReductionReferencePrice')||' '
			||(payload->>'ReasonforCapitalReduction'),',' ORDER BY date) FROM dataset_records WHERE dataset='TaiwanStockCapitalReductionReferencePrice'),''),
		COALESCE((SELECT string_agg(symbol||' '||date||' '||status||' '||COALESCE(counted::text,''),',' ORDER BY date) FROM share_action_checks),'')`).Scan(&days, &checks); err != nil {
		t.Fatal(err)
	}
	return days, checks
}

func TestSyncRecordsWhatTheListLeftOut(t *testing.T) {
	s, ctx := testStore(t), context.Background()
	seedArima(t, s)
	// While it does not trade nobody knows of a reference price.
	if err := Sync(ctx, s, "2024-11-18", time.Minute); err != nil {
		t.Fatal(err)
	}
	if days, checks := reductionsOf(t, s); days+checks != "" {
		t.Fatalf("before it trades again: %q %q", days, checks)
	}
	for range 2 {
		if err := Sync(ctx, s, "2024-11-19", time.Minute); err != nil {
			t.Fatal(err)
		}
		days, checks := reductionsOf(t, s)
		if days != "8101 2024-11-19 1.9 9.5 Making up losses" || checks != "8101 2024-11-19 recorded 2024-09-13" {
			t.Fatalf("recorded %q %q", days, checks)
		}
	}
	// Nothing to look at again until the next day's reference prices.
	var waiting int
	if err := s.DB.QueryRow(ctx, `SELECT count(*) FROM instruments i LEFT JOIN share_action_scans d USING(symbol) WHERE i.kind='stock' AND d.through IS DISTINCT FROM '2024-11-19'`).Scan(&waiting); err != nil || waiting != 0 {
		t.Fatalf("%d stocks not looked at, %v", waiting, err)
	}
}

func TestSyncLeavesTheProvidersOwnRecord(t *testing.T) {
	s, ctx := testStore(t), context.Background()
	seedArima(t, s)
	if _, err := s.DB.Exec(ctx, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockCapitalReductionReferencePrice','8101','2024-11-19','0',
		'{"ClosingPriceonTheLastTradingDay":1.9,"PostReductionReferencePrice":9.5,"ReasonforCapitalReduction":"Making up losses","provider":true}',1)`); err != nil {
		t.Fatal(err)
	}
	if err := Sync(ctx, s, "2024-11-20", time.Minute); err != nil {
		t.Fatal(err)
	}
	if _, checks := reductionsOf(t, s); checks != "" {
		t.Errorf("one on record was looked at: %q", checks)
	}
}

// The reference price does not follow from the shares: an administrator has to
// look, until the count or the provider's record explains it.
func TestSyncAsksWhereTheRecordsDisagree(t *testing.T) {
	s, ctx := testStore(t), context.Background()
	seedArima(t, s)
	if _, err := s.DB.Exec(ctx, `UPDATE dataset_records SET payload='{"NumberOfSharesIssued":20000000}' WHERE symbol='8101' AND dataset='TaiwanStockShareholding' AND date='2024-09-13'`); err != nil {
		t.Fatal(err)
	}
	if err := Sync(ctx, s, "2024-11-19", time.Minute); err != nil {
		t.Fatal(err)
	}
	if days, checks := reductionsOf(t, s); days != "" || checks != "8101 2024-11-19 review 2024-09-13" {
		t.Fatalf("%q %q", days, checks)
	}
	// The count is corrected, and the next day's look has the reason.
	if _, err := s.DB.Exec(ctx, `UPDATE dataset_records SET payload='{"NumberOfSharesIssued":14566216}' WHERE symbol='8101' AND dataset='TaiwanStockShareholding' AND date='2024-09-13';
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockPriceLimit','8101','2024-11-20','0','{"reference_price":10.45,"limit_up":11.45,"limit_down":9.41}',1)`); err != nil {
		t.Fatal(err)
	}
	if err := Sync(ctx, s, "2024-11-20", time.Minute); err != nil {
		t.Fatal(err)
	}
	if days, checks := reductionsOf(t, s); days != "8101 2024-11-19 1.9 9.5 Making up losses" || checks != "8101 2024-11-19 recorded 2024-09-13" {
		t.Errorf("%q %q", days, checks)
	}
	// What an administrator has put aside stays so.
	if _, err := s.DB.Exec(ctx, `DELETE FROM dataset_records WHERE dataset='TaiwanStockCapitalReductionReferencePrice'; UPDATE share_action_checks SET status='dismissed'; DELETE FROM share_action_scans`); err != nil {
		t.Fatal(err)
	}
	if err := Sync(ctx, s, "2024-11-20", time.Minute); err != nil {
		t.Fatal(err)
	}
	if days, checks := reductionsOf(t, s); days != "" || checks != "8101 2024-11-19 dismissed 2024-09-13" {
		t.Errorf("put aside: %q %q", days, checks)
	}
}

// Where the exchange still counts the old shares only the price asks for a look,
// and the count of some weeks later answers.
func TestSyncWaitsForTheCount(t *testing.T) {
	s, ctx := testStore(t), context.Background()
	seedArima(t, s)
	if _, err := s.DB.Exec(ctx, `DELETE FROM dataset_records WHERE symbol='8101' AND dataset='TaiwanStockShareholding' AND date='2024-09-13'`); err != nil {
		t.Fatal(err)
	}
	if err := Sync(ctx, s, "2024-11-19", time.Minute); err != nil {
		t.Fatal(err)
	}
	if days, checks := reductionsOf(t, s); days != "" || checks != "8101 2024-11-19 review " {
		t.Fatalf("%q %q", days, checks)
	}
	if _, err := s.DB.Exec(ctx, `INSERT INTO prices(symbol,date,close,volume,market,source,revision) VALUES('8101','2024-12-20',12,1000,'twse','test',1);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockShareholding','8101','2024-12-16','0','{"NumberOfSharesIssued":14566216}',1),
		 ('TaiwanStockPriceLimit','8101','2024-12-20','0','{"reference_price":12,"limit_up":13.2,"limit_down":10.8}',1)`); err != nil {
		t.Fatal(err)
	}
	if err := Sync(ctx, s, "2024-12-20", time.Minute); err != nil {
		t.Fatal(err)
	}
	if days, checks := reductionsOf(t, s); days != "8101 2024-11-19 1.9 9.5 Making up losses" || checks != "8101 2024-11-19 recorded 2024-12-16" {
		t.Errorf("%q %q", days, checks)
	}
}
