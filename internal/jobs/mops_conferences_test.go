package jobs

import (
	"context"
	"os"
	"testing"
	"time"

	"twstock/internal/provider"
)

func TestImportMOPSConferences(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	page, err := os.ReadFile("../provider/testdata/mops-t100sb02-2454-2021-01.html")
	if err != nil {
		t.Fatal(err)
	}
	asked := []string{}
	original := mopsConferencePage
	mopsConferencePage = func(ctx context.Context, o *provider.Official, market string, year int, month time.Month) ([]byte, error) {
		asked = append(asked, market+" "+time.Date(year, month, 1, 0, 0, 0, 0, time.UTC).Format("2006-01"))
		if market == "sii" && year == 2021 && month == time.January {
			return page, nil
		}
		return []byte("<html></html>"), nil
	}
	defer func() { mopsConferencePage = original }()
	if err := ImportMOPSConferences(ctx, s, nil, "2021-01", "2021-02", 0, func(string) {}); err != nil {
		t.Fatal(err)
	}
	if len(asked) != 4 || asked[0] != "sii 2021-01" || asked[3] != "otc 2021-02" {
		t.Fatalf("asked %v", asked)
	}
	var date, key, clock, name string
	if err := s.DB.QueryRow(ctx, `SELECT date::text,record_key,payload->>'time',payload->>'name' FROM dataset_records WHERE dataset=$1 AND symbol='2454'`,
		MOPSConferenceDataset).Scan(&date, &key, &clock, &name); err != nil {
		t.Fatal(err)
	}
	if date != "2021-01-27" || key != "16:00" || clock != "16:00" || name != "聯發科" {
		t.Fatalf("stored %s %s %s %s", date, key, clock, name)
	}
}
