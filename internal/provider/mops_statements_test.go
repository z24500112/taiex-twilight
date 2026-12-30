package provider

import (
	"os"
	"reflect"
	"testing"
)

// The fixtures keep the title and a few rows of each statement of MediaTek's
// 2024 Q3 and Q4 t164sb01 pages, in the page's Big5 encoding.
func TestParseMOPSIncome(t *testing.T) {
	read := func(name string, season int) map[string]MOPSLine {
		t.Helper()
		page, err := os.ReadFile("testdata/" + name)
		if err != nil {
			t.Fatal(err)
		}
		lines, err := ParseMOPSIncome(page, season)
		if err != nil {
			t.Fatal(err)
		}
		byCode := map[string]MOPSLine{}
		for _, line := range lines {
			byCode[line.Code] = line
		}
		return byCode
	}
	q3 := read("mops-t164sb01-2454-2024Q3.html", 3)
	if _, ok := q3["1100"]; ok {
		t.Fatal("a balance sheet line was read as income")
	}
	if _, ok := q3["A20300"]; ok {
		t.Fatal("a cash flow line was read as income")
	}
	for code, want := range map[string]map[int]float64{
		"5000": {3: 67465873, 9: 196158189},
		"6100": {3: 4233215, 9: 11443881},
		"6200": {3: 2985443, 9: 8752502},
		"6300": {3: 33260937, 9: 95240679},
		"6000": {3: 40483455, 9: 115384527},
	} {
		if !reflect.DeepEqual(q3[code].Amounts, want) {
			t.Fatalf("Q3 %s: %+v, want %v", code, q3[code], want)
		}
	}
	if q3["6300"].Label != "Research and development expenses" {
		t.Fatalf("label %q", q3["6300"].Label)
	}
	q4 := read("mops-t164sb01-2454-2024Q4.html", 4)
	if !reflect.DeepEqual(q4["6300"].Amounts, map[int]float64{12: 131993135}) ||
		!reflect.DeepEqual(q4["5000"].Amounts, map[int]float64{12: 267200185}) {
		t.Fatalf("Q4: %+v %+v", q4["6300"], q4["5000"])
	}
}

// The preference share capital is line 3120 (8112), or 31103 of a financial
// holding company, which can carry other preference shares as a liability
// (2887). MediaTek has none.
func TestParseMOPSPreferred(t *testing.T) {
	for name, want := range map[string]*MOPSPreferred{
		"mops-t164sb01-8112-2026Q3.html": {"3120", 300000},
		"mops-t164sb01-2887-2026Q3.html": {"31103", 13946680},
		"mops-t164sb01-2454-2024Q3.html": nil,
	} {
		page, err := os.ReadFile("testdata/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if got, err := ParseMOPSPreferred(page); err != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("%s: %+v, %v, want %+v", name, got, err, want)
		}
	}
}

// The statements of a company without subsidiaries are on a page of their own.
func TestParseMOPSIndividualStatement(t *testing.T) {
	page, err := os.ReadFile("testdata/mops-t164sb01-2836-2026Q3-individual.html")
	if err != nil {
		t.Fatal(err)
	}
	if assets, err := ParseMOPSTotalAssets(page); err != nil || assets == nil || *assets != 356482246 {
		t.Errorf("total assets %v, %v", assets, err)
	}
	if preferred, err := ParseMOPSPreferred(page); err != nil || preferred == nil || *preferred != (MOPSPreferred{"31103", 400000}) {
		t.Errorf("preference share capital %v, %v", preferred, err)
	}
	lines, err := ParseMOPSIncome(page, 3)
	if err != nil {
		t.Fatal(err)
	}
	stated := map[string]map[int]float64{}
	for _, line := range lines {
		stated[line.Code] = line.Amounts
	}
	if stated["67500"][3] != .22 || stated["67700"][3] != .22 || len(stated["67500"]) != 2 {
		t.Errorf("earnings per share %v", stated)
	}
	if none, err := ParseMOPSTotalAssets([]byte("<h4>\xc0\xc9\xae\xd7\xa4\xa3\xa6s\xa6b!</h4>")); err != nil || none != nil {
		t.Errorf("a page without statements: %v, %v", none, err)
	}
}

func TestMOPSAmount(t *testing.T) {
	for cell, want := range map[string]float64{"1,234": 1234, "(52,535)": -52535, "-7": -7, "0": 0} {
		if got := mopsAmount(cell); got == nil || *got != want {
			t.Fatalf("%q: %v", cell, got)
		}
	}
	for _, cell := range []string{"", "-", "Selling expenses"} {
		if got := mopsAmount(cell); got != nil {
			t.Fatalf("%q: %v", cell, *got)
		}
	}
}
