package jobs

import (
	"context"
	"testing"
)

func TestPSBHistoricalStorageAndCheckpoint(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	_, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market) VALUES('6912','歷史股票','emerging'),('7607','無成交','emerging');
 INSERT INTO calendar(market,date,is_open,source) VALUES('all','2023-11-01',true,'test'),('emerging','2023-11-01',true,'test'),('all','2024-01-02',true,'test')`)
	if err != nil {
		t.Fatal(err)
	}
	rows := []map[string]any{
		{"stock_id": "6912", "收盤": "7.00", "漲跌": "-0.05", "開盤": "7.00", "最高": "7.13", "最低": "6.80", "成交股數": "26,000", "成交金額(元)": "181,240", "發行股數": "130,000,000"},
		{"stock_id": "7607", "收盤": "---", "漲跌": "---", "開盤": "---", "最高": "---", "最低": "---", "成交股數": "0", "成交金額(元)": "0", "發行股數": "10,000,000"},
	}
	for n := 0; n < 2; n++ {
		if _, err = w.saveOfficial(ctx, "psb", "2023-11-01", "prices", rows); err != nil {
			t.Fatal(err)
		}
	}
	var volume, issued int64
	var amount float64
	var source, market string
	if err = s.DB.QueryRow(ctx, `SELECT p.volume,p.amount,p.source,p.market,s.issued FROM prices p JOIN shares s USING(symbol,date) WHERE p.symbol='6912'`).Scan(&volume, &amount, &source, &market, &issued); err != nil {
		t.Fatal(err)
	}
	if volume != 26000 || amount != 181240 || issued != 130000000 || source != "tpex_psb_official" || market != "emerging" {
		t.Fatal(volume, amount, issued, source, market)
	}
	var missingPrice bool
	var count int
	s.DB.QueryRow(ctx, `SELECT close IS NULL AND open IS NULL AND volume=0 FROM prices WHERE symbol='7607'`).Scan(&missingPrice)
	if !missingPrice {
		t.Fatal("untraded prices must remain null")
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM prices`).Scan(&count)
	if count != 2 {
		t.Fatal("replay duplicated prices", count)
	}
	// A source revision can retract a previously published close. Keep the
	// missing value without dereferencing it or retaining a stale price.
	rows[0]["收盤"] = "---"
	if _, err = w.saveOfficial(ctx, "psb", "2023-11-01", "prices", rows[:1]); err != nil {
		t.Fatal(err)
	}
	if err = s.DB.QueryRow(ctx, `SELECT close IS NULL FROM prices WHERE symbol='6912'`).Scan(&missingPrice); err != nil || !missingPrice {
		t.Fatal("retracted close must remain null", err)
	}
	var id int64
	p := Params{Start: "2023-11-01", End: "2024-01-02", Market: "psb"}
	s.DB.QueryRow(ctx, `INSERT INTO jobs(kind,params,state) VALUES('official',$1,'running') RETURNING id`, marshal(p)).Scan(&id)
	if err = w.officialPSBStep(ctx, job{ID: id, Params: p}); err != nil {
		t.Fatal(err)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items WHERE job_id=$1`, id).Scan(&count)
	if count != 1 {
		t.Fatal("must deduplicate markets and exclude 2024", count)
	}
	if err = w.dispatchAnalysisRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM analysis_refresh`).Scan(&count)
	if count != 0 {
		t.Fatal("dirty dates should already be transferred to durable work", count)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items i JOIN jobs j ON j.id=i.job_id WHERE j.params->>'purpose'='current-analysis'`).Scan(&count)
	if count != 2 {
		t.Fatal("each repaired stock must be ready while bulk repair is running", count)
	}
	s.DB.Exec(ctx, `UPDATE jobs SET state='completed' WHERE id=$1`, id)
	if err = w.dispatchAnalysisRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items ji JOIN jobs j ON j.id=ji.job_id WHERE j.kind='recalculate'`).Scan(&count)
	if count != 2 {
		t.Fatal("bulk completion must preserve existing scheduled items", count)
	}
}
