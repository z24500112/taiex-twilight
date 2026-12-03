package jobs

import (
	"context"
	"testing"
	"twstock/internal/quality"
)

func TestOfficialHistoryOnlyFillsExplicitMissingRows(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	_, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market) VALUES('1101','既有','twse'),('1102','漏列','twse'),('1103','來源未列','twse');
 INSERT INTO prices(symbol,date,volume,market,source,revision) SELECT symbol,'2026-06-11',1000,'twse','fixture',1 FROM instruments;
 INSERT INTO institutional(symbol,date,trust_buy,trust_sell,foreign_buy,foreign_sell,dealer_buy,dealer_sell,source,revision) VALUES('1101','2026-06-11',123,0,0,0,0,0,'finmind',1);`)
	if err != nil {
		t.Fatal(err)
	}
	row := func(symbol string) map[string]any {
		return map[string]any{"stock_id": symbol, "投信買進股數": "0", "投信賣出股數": "0", "外陸資買進股數(不含外資自營商)": "1,209,594", "外陸資賣出股數(不含外資自營商)": "1,189,297", "外資自營商買進股數": "0", "外資自營商賣出股數": "0", "自營商買進股數(自行買賣)": "0", "自營商賣出股數(自行買賣)": "0", "自營商買進股數(避險)": "2,465,045", "自營商賣出股數(避險)": "3,341,851"}
	}
	rows := []map[string]any{row("1101"), row("1102"), row("9999")}
	if n, e := w.saveOfficialInstitutionGaps(ctx, "twse", "2026-06-11", rows); e != nil || n != 1 {
		t.Fatal(n, e)
	}
	if n, e := w.saveOfficialInstitutionGaps(ctx, "twse", "2026-06-11", rows); e != nil || n != 0 {
		t.Fatal("replay", n, e)
	}
	var count int
	var old, foreign int64
	var source string
	s.DB.QueryRow(ctx, `SELECT count(*) FROM institutional`).Scan(&count)
	if count != 2 {
		t.Fatal("invented or duplicated rows", count)
	}
	s.DB.QueryRow(ctx, `SELECT trust_buy FROM institutional WHERE symbol='1101'`).Scan(&old)
	if old != 123 {
		t.Fatal("existing data overwritten")
	}
	s.DB.QueryRow(ctx, `SELECT foreign_buy,source FROM institutional WHERE symbol='1102'`).Scan(&foreign, &source)
	if foreign != 1209594 || source != "twse_official" {
		t.Fatal("incorrect units or provenance", foreign, source)
	}
	bad := row("1103")
	delete(bad, "投信買進股數")
	if _, e := w.saveOfficialInstitutionGaps(ctx, "twse", "2026-06-11", []map[string]any{bad}); e == nil {
		t.Fatal("missing value became zero")
	}
	// Existing partial provider rows are gaps too; a complete explicit exchange
	// row may fill them, retaining its own source and preserving the raw history.
	if _, e := s.DB.Exec(ctx, `UPDATE institutional SET foreign_buy=NULL WHERE symbol='1102';UPDATE institutional SET source='finmind' WHERE symbol='1102'`); e != nil {
		t.Fatal(e)
	}
	if n, e := w.saveOfficialInstitutionGaps(ctx, "twse", "2026-06-11", rows); e != nil || n != 1 {
		t.Fatal("partial row not repaired", n, e)
	}
	if e := s.DB.QueryRow(ctx, `SELECT foreign_buy,source FROM institutional WHERE symbol='1102'`).Scan(&foreign, &source); e != nil || foreign != 1209594 || source != "twse_official" {
		t.Fatal("partial-row source", foreign, source, e)
	}
	_, err = s.DB.Exec(ctx, `INSERT INTO calendar(market,date,is_open,source) VALUES('all','2026-06-11',true,'test'),('twse','2026-06-11',true,'test'),('all','2026-06-12',true,'test') ON CONFLICT DO NOTHING`)
	if err != nil {
		t.Fatal(err)
	}
	var id int64
	p := Params{Purpose: "history-gaps", Start: "2026-06-11", End: "2026-06-12"}
	if err = s.DB.QueryRow(ctx, `INSERT INTO jobs(kind,params,state) VALUES('official',$1,'running') RETURNING id`, marshal(p)).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if err = w.officialHistoryGapStep(ctx, job{ID: id, Params: p}); err != nil {
		t.Fatal(err)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items WHERE job_id=$1`, id).Scan(&count)
	if count != 4 {
		t.Fatal("expected one institution date, one missing price date, two historical share dates", count)
	}
	price := map[string]any{"stock_id": "1102", "收盤價": "10.00", "開盤價": "9.00", "最高價": "11.00", "最低價": "8.50", "成交股數": "1,001", "成交金額": "10,100", "漲跌價差": "1.00", "漲跌(+/-)": "+"}
	if n, e := w.saveOfficialPriceGaps(ctx, "twse", "2026-06-12", []map[string]any{price}); e != nil || n != 1 {
		t.Fatal(n, e)
	}
	price["收盤價"] = "999"
	if n, e := w.saveOfficialPriceGaps(ctx, "twse", "2026-06-12", []map[string]any{price}); e != nil || n != 0 {
		t.Fatal("price replay must not overwrite", n, e)
	}
	var close float64
	s.DB.QueryRow(ctx, `SELECT close FROM prices WHERE symbol='1102' AND date='2026-06-12'`).Scan(&close)
	if close != 10 {
		t.Fatal(close)
	}
	zero := map[string]any{"stock_id": "1103", "date": "2026-06-12", "收盤價": "--", "成交股數": "0", "成交金額": "0", "成交筆數": "0"}
	if _, e := w.saveOfficialPriceGaps(ctx, "twse", "2026-06-12", []map[string]any{zero}); e != nil {
		t.Fatal(e)
	}
	var confirmed bool
	if err = s.DB.QueryRow(ctx, `SELECT p.close IS NULL AND b.confirmed_no_trades FROM prices p JOIN effective_broker_daily b USING(symbol,date) WHERE p.symbol='1103' AND p.date='2026-06-12'`).Scan(&confirmed); err != nil || !confirmed {
		t.Fatal("explicit zero trades must be retained without a fabricated candle", confirmed, err)
	}
}

func TestOfficialEventsRetainETFSuffixAndSkipOtherProducts(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('00793B','債券 ETF','tpex','etf'),('030050','非支援權證','twse','warrant')`); err != nil {
		t.Fatal(err)
	}
	day := "2026-09-18"
	for _, symbol := range []string{"00793B", "030050", "9999"} {
		if err := quality.SaveEvent(ctx, s, quality.Event{Symbol: symbol, Kind: "delisting", Start: &day, Observed: "2026-11-07", Source: "official-fixture", Key: symbol}); err != nil {
			t.Fatal(err)
		}
	}
	var count int
	if err := s.DB.QueryRow(ctx, `SELECT count(*) FROM instrument_events`).Scan(&count); err != nil || count != 1 {
		t.Fatal("ETF suffix lost or unsupported product accepted", count, err)
	}
	if err := s.DB.QueryRow(ctx, `SELECT count(*) FROM instruments WHERE symbol='00793B' AND delisted_on='2026-09-18'`).Scan(&count); err != nil || count != 1 {
		t.Fatal("ETF lifecycle was not updated", count, err)
	}
}

func TestEmergingSharesPreservesDatedSources(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	_, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market) VALUES('3168','轉板股票','twse'),('2941','既有股數','tpex'),('7763','轉板前零股數','emerging'),('6855','缺值股數','emerging');
 INSERT INTO shares(symbol,date,issued,source,revision) VALUES('3168','2024-03-26',78099649,'finmind',1),('2941','2021-11-08',13990000,'finmind',1);`)
	if err != nil {
		t.Fatal(err)
	}
	rows := []map[string]any{{"stock_id": "3168", "發行股數": "69,399,649"}, {"stock_id": "2941", "發行股數": "999"}, {"stock_id": "9999", "發行股數": "123"}, {"stock_id": "7763", "發行股數": "0"}, {"stock_id": "6855", "發行股數": "-"}}
	for n := 0; n < 2; n++ {
		if saved, e := w.saveEmergingShareGaps(ctx, "2021-11-08", rows); e != nil || saved != 1-n {
			t.Fatal("must count only valid saved denominators", saved, e)
		}
	}
	var count int
	if err = s.DB.QueryRow(ctx, `SELECT count(*) FROM shares WHERE (symbol='3168' AND date='2021-11-08' AND issued=69399649 AND source='tpex_emerging_official') OR (symbol='3168' AND date='2024-03-26' AND issued=78099649 AND source='finmind') OR (symbol='2941' AND issued=13990000)`).Scan(&count); err != nil || count != 3 {
		t.Fatal("historical date, source preservation or replay failed", count, err)
	}
	if err = s.DB.QueryRow(ctx, `SELECT count(*) FROM analysis_refresh WHERE symbol='3168' AND from_date='2021-11-08'`).Scan(&count); err != nil || count != 1 {
		t.Fatal("historical share repair must automatically recalculate", count, err)
	}
	if err = s.DB.QueryRow(ctx, `SELECT count(*) FROM shares WHERE symbol='7763'`).Scan(&count); err != nil || count != 0 {
		t.Fatal("zero denominator became effective", count, err)
	}
	if err = s.DB.QueryRow(ctx, `SELECT count(*) FROM coverage WHERE symbol='7763' AND dataset='shares' AND status='no_data' AND rows=0`).Scan(&count); err != nil || count != 1 {
		t.Fatal("unavailable denominator needs a visible reason", count, err)
	}
	if err = s.DB.QueryRow(ctx, `SELECT count(*) FROM shares WHERE symbol='6855'`).Scan(&count); err != nil || count != 0 {
		t.Fatal("dash denominator became effective", count, err)
	}
	if err = s.DB.QueryRow(ctx, `SELECT count(*) FROM coverage WHERE symbol='6855' AND dataset='shares' AND status='no_data'`).Scan(&count); err != nil || count != 1 {
		t.Fatal("dash denominator lost missing-value evidence", count, err)
	}
	rows[0]["發行股數"] = "70,000,000"
	if saved, e := w.saveEmergingShareGaps(ctx, "2021-11-08", rows); e != nil || saved != 1 {
		t.Fatal("same-source revision must be applied once", saved, e)
	}
	rows[0]["發行股數"] = "0"
	if _, e := w.saveEmergingShareGaps(ctx, "2021-11-08", rows); e != nil {
		t.Fatal(e)
	}
	if err = s.DB.QueryRow(ctx, `SELECT count(*) FROM shares WHERE symbol='3168' AND date='2021-11-08'`).Scan(&count); err != nil || count != 0 {
		t.Fatal("invalid source revision retained old effective denominator", count, err)
	}
}

func TestEmergingPriceGapsPreserveLastAndPriorAverage(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market) VALUES('6939','有零股成交','emerging'),('6920','價量未公布','emerging')`); err != nil {
		t.Fatal(err)
	}
	rows := []map[string]any{
		{"stock_id": "6939", "date": "2024-05-29", "收盤": "42.30", "最高": "42.30", "最低": "42.30", "前日均價": "40.68", "漲跌": "+1.62", "成交股數": "1", "成交金額": "42", "成交筆數": "1", "發行股數": "34,795,161"},
		{"stock_id": "6920", "date": "2024-05-29", "收盤": "-", "成交股數": "-", "成交金額": "-", "成交筆數": "-"},
	}
	for n := 0; n < 2; n++ {
		if saved, err := w.saveOfficialPriceGaps(ctx, "tpex_emerging", "2024-05-29", rows); err != nil || saved != 1-n {
			t.Fatal("only persisted valid trade counted, replay is idempotent", saved, err)
		}
	}
	var ok bool
	if err := s.DB.QueryRow(ctx, `SELECT open IS NULL AND high=42.3 AND low=42.3 AND close=42.3 AND previous_average=40.68 AND volume=1 AND amount=42 AND change=1.62 AND market='emerging' AND source='tpex_emerging_official' FROM prices WHERE symbol='6939'`).Scan(&ok); err != nil || !ok {
		t.Fatal("emerging HLC, one-share unit or provenance changed", ok, err)
	}
	var count int
	for _, query := range []string{`SELECT count(*) FROM prices WHERE symbol='6920'`, `SELECT count(*) FROM shares`} {
		if err := s.DB.QueryRow(ctx, query).Scan(&count); err != nil || count != 0 {
			t.Fatal("unavailable price or partial denominator became effective", count, err)
		}
	}
	if err := s.DB.QueryRow(ctx, `SELECT count(*) FROM analysis_refresh WHERE symbol='6939' AND from_date='2024-05-29'`).Scan(&count); err != nil || count != 1 {
		t.Fatal("saved trade did not schedule recalculation", count, err)
	}
}
