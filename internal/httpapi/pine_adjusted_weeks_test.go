package httpapi

import (
	"encoding/json"
	"testing"
)

func adjustedWeeksFixture(t *testing.T, snapshot, through string) *recoveryFixture {
	t.Helper()
	var data map[string]json.RawMessage
	decodePineMinuteSnapshot(t, snapshot, &data)
	var cutoff string
	if err := json.Unmarshal(data["through"], &cutoff); err != nil || cutoff != through || string(data["registered_split_overrides"]) != "0" || string(data["verificationStart"]) != `"2021-01-01"` {
		t.Fatal("unexpected cutoff, verification period or split override")
	}
	f := recoverySetup(t)
	f.sql(t, "CREATE TABLE pine_week_samples PARTITION OF sampled_minutes DEFAULT")
	for _, table := range []string{"instruments", "market_periods", "prices", "dataset_records", "instrument_events", "calendar",
		"market_calendar", "market_holidays", "official_minute_days", "official_minutes", "sampled_minutes"} {
		f.sql(t, "INSERT INTO "+table+" SELECT * FROM jsonb_populate_recordset(NULL::"+table+",$1)", data[table])
	}
	f.sql(t, `INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows)
		SELECT symbol,dataset,start_date,end_date,source,status,rows FROM jsonb_populate_recordset(NULL::coverage,$1)`, data["coverage"])
	return f
}
