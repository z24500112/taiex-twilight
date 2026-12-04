package provider

import (
	"os"
	"strings"
	"testing"
)

func TestParseMOPSConferences(t *testing.T) {
	page, err := os.ReadFile("testdata/mops-t100sb02-2454-2021-01.html")
	if err != nil {
		t.Fatal(err)
	}
	conferences := ParseMOPSConferences(page)
	if len(conferences) != 1 {
		t.Fatalf("conferences: %+v", conferences)
	}
	c := conferences[0]
	if c.Symbol != "2454" || c.Name != "聯發科" || c.Date != "2021-01-27" || c.Time != "16:00" || c.Place != "線上法說會" ||
		!strings.Contains(c.Summary, "2020年第四季線上法人說明會") {
		t.Fatalf("conference: %+v", c)
	}
}
