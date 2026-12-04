package provider

import (
	"os"
	"testing"
)

// Excerpts of the reports' text (pdftotext -raw) around the note of employee
// benefits, depreciation and amortization by function, in the auditors' two
// layouts: a matrix of natures by function (MediaTek, GlobalWafers, Largan),
// and one table per nature with the functions as rows (Taiwan Cement,
// Vanguard, Chunghwa Telecom, TSMC). Amounts are in thousands of TWD.
func TestParseFunctionExpenses(t *testing.T) {
	type want struct {
		nature               string
		months               int
		cost, expense, total float64
	}
	for _, c := range []struct {
		file   string
		season int
		lines  []want
	}{
		{"report-2454-2024Q3.txt", 3, []want{
			{FunctionEmployeeBenefit, 3, 12107 + 351590, 746782 + 24348924, 758889 + 24700514},
			{FunctionDepreciation, 3, 78823, 3086412, 3165235},
			{FunctionAmortization, 3, 308, 2133229, 2133537},
			{FunctionEmployeeBenefit, 9, 37738 + 1006227, 2193326 + 73238546, 2231064 + 74244773},
			{FunctionDepreciation, 9, 215455, 9095731, 9311186},
			{FunctionAmortization, 9, 1571, 6167813, 6169384},
		}},
		// Labels and amounts that wrap onto the next lines.
		{"report-2454-2022Q3.txt", 3, []want{
			{FunctionEmployeeBenefit, 3, 13030 + 397170, 646587 + 24558482, 659617 + 24955652},
			{FunctionDepreciation, 3, 30288, 2459497, 2489785},
			{FunctionAmortization, 3, 1303, 1451271, 1452574},
			{FunctionEmployeeBenefit, 9, 39164 + 1253922, 1819861 + 75362765, 1859025 + 76616687},
			{FunctionDepreciation, 9, 93106, 6480046, 6573152},
			{FunctionAmortization, 9, 4174, 4154423, 4158597},
		}},
		{"report-6488-2024Q4.txt", 4, []want{
			{FunctionDepreciation, 12, 7805763, 241958, 8047721},
			{FunctionAmortization, 12, 18426, 3327, 21753},
			{FunctionEmployeeBenefit, 12, 8157203 + 1136828 + 585283 + 227737, 2487430 + 277874 + 113745 + 89075, 10644633 + 1414702 + 699028 + 316812},
		}},
		{"report-6488-2024Q2.txt", 2, []want{
			{FunctionEmployeeBenefit, 3, 1974390 + 279331 + 145198 + 56816, 674737 + 77646 + 29955 + 26190, 2649127 + 356977 + 175153 + 83006},
			{FunctionDepreciation, 3, 1924906, 55614, 1980520},
			{FunctionAmortization, 3, 4615, 830, 5445},
			{FunctionEmployeeBenefit, 6, 3852843 + 555741 + 289924 + 121483, 1061619 + 150460 + 58116 + 49154, 4914462 + 706201 + 348040 + 170637},
			{FunctionDepreciation, 6, 3711472, 120623, 3832095},
			{FunctionAmortization, 6, 9139, 1673, 10812},
		}},
		{"report-3008-2024Q4.txt", 4, []want{
			{FunctionDepreciation, 12, 5584568, 453223, 6037791},
			{FunctionAmortization, 12, 26596, 165558, 192154},
			{FunctionEmployeeBenefit, 12, 6373220 + 502278 + 171812 + 227432, 4605766 + 196623 + 85123 + 67402, 10978986 + 698901 + 256935 + 294834},
		}},
		{"report-1101-2024Q3.txt", 3, []want{
			{FunctionDepreciation, 3, 3844832, 366618, 4211450},
			{FunctionDepreciation, 9, 9204154, 929967, 10134121},
			{FunctionAmortization, 3, 400449, 10 + 28189 + 1044, 429692},
			{FunctionAmortization, 9, 1095781, 84 + 75914 + 3350, 1175129},
			{FunctionEmployeeBenefit, 3, 2612918, 1826282, 4439200},
			{FunctionEmployeeBenefit, 9, 6895281, 4370064, 11265345},
		}},
		{"report-5347-2024Q1.txt", 1, []want{
			{FunctionDepreciation, 3, 2019431, 32688, 2052119},
			{FunctionAmortization, 3, 33051, 4984, 38035},
			{FunctionEmployeeBenefit, 3, 1949909, 632716, 2582625},
		}},
		{"report-2412-2024Q2.txt", 2, []want{
			{FunctionDepreciation, 3, 7685649, 528112, 8213761},
			{FunctionDepreciation, 6, 15387382, 1062868, 16450250},
			{FunctionAmortization, 3, 1846888, 22333 + 15442 + 9937, 1894600},
			{FunctionAmortization, 6, 3685677, 42766 + 31188 + 21961, 3781592},
			{FunctionEmployeeBenefit, 3, 5695461, 6484696, 12180157},
			{FunctionEmployeeBenefit, 6, 11218173, 12812432, 24030605},
		}},
		{"report-2330-2024Q3.txt", 3, []want{
			{FunctionEmployeeBenefit, 3, 43538300, 36856926, 80395226},
			{FunctionEmployeeBenefit, 9, 115999386, 97087469, 213086855},
		}},
		// A matrix with a non-operating column, and employee benefits only by kind.
		{"report-1301-2026Q3.txt", 3, []want{
			{FunctionEmployeeBenefit, 3, 1808174 + 140881 + 87557 + 75423, 1140348 + 18809 + 38184 + 2460 + 24217, 2948522 + 159690 + 125741 + 2460 + 99640},
			{FunctionDepreciation, 3, 2153763, 253766, 2407558},
			{FunctionAmortization, 3, 185929, 709, 189992},
			{FunctionEmployeeBenefit, 9, 4859984 + 426134 + 267946 + 248108, 2881677 + 218069 + 114358 + 7130 + 58886, 7741661 + 644203 + 382304 + 7130 + 306994},
			{FunctionDepreciation, 9, 6842030, 698307, 7540424},
			{FunctionAmortization, 9, 591388, 1996, 603674},
		}},
		// One matrix a period, its functions named once, costs and expenses
		// split into continuing and discontinued operations, "--" for none:
		// the continuing ones are kept, and last year's matrices are skipped.
		{"report-1314-2026Q3.txt", 3, []want{
			{FunctionEmployeeBenefit, 3, 178303 + 15169 + 6797 + 6701, 59235 + 268 + 2710 + 9629, 237538 + 15437 + 9507 + 16330},
			{FunctionDepreciation, 3, 252506, 88051, 342623},
			{FunctionAmortization, 3, 60, 1826, 1886},
			{FunctionEmployeeBenefit, 9, 533626 + 49267 + 22018 + 23021, 242065 + 24550 + 10685 + 21371, 775691 + 73817 + 32703 + 44392},
			{FunctionDepreciation, 9, 749785, 280957, 1036964},
			{FunctionAmortization, 9, 249, 5582, 5831},
		}},
		// One table a period with the functions as columns, amounts after dollar
		// signs on the next lines, period labels after the tables, three kinds of
		// depreciation, then employee benefits by kind that repeat the totals.
		{"report-1216-2026Q3.txt", 3, []want{
			{FunctionEmployeeBenefit, 3, 6778762, 15711722, 22490484},
			{FunctionDepreciation, 3, 2611899 + 494746, 3365594 + 4728176 + 35259, 5977493 + 5222922 + 35259},
			{FunctionAmortization, 3, 23777, 365067, 388844},
			{FunctionEmployeeBenefit, 9, 19777986, 46965861, 66743847},
			{FunctionDepreciation, 9, 7739185 + 1473452, 10045870 + 14167926 + 97854, 17785055 + 15641378 + 97854},
			{FunctionAmortization, 9, 69612, 1087706, 1157318},
		}},
	} {
		text, err := os.ReadFile("testdata/" + c.file)
		if err != nil {
			t.Fatal(err)
		}
		lines, err := ParseFunctionExpenses(string(text), c.season)
		if err != nil {
			t.Fatal(c.file, err)
		}
		got := map[string]FunctionExpense{}
		for _, l := range lines {
			got[l.Nature+"/"+string(rune('0'+l.Months/10))+string(rune('0'+l.Months%10))] = l
		}
		if len(lines) != len(c.lines) {
			t.Errorf("%s: %d lines, want %d: %+v", c.file, len(lines), len(c.lines), lines)
		}
		for _, w := range c.lines {
			l, ok := got[w.nature+"/"+string(rune('0'+w.months/10))+string(rune('0'+w.months%10))]
			if !ok || l.Cost != w.cost*1000 || l.Expense != w.expense*1000 || l.Total != w.total*1000 {
				t.Errorf("%s %s %d months: got %+v, want %v", c.file, w.nature, w.months, l, w)
			}
		}
	}
}

func TestFunctionMonths(t *testing.T) {
	for label, months := range map[string]int{
		"113 年第三季 112 年第三季": 3, "113 年前三季": 9, "113年度": 12, "113年1月1日至6月30日": 6,
		"113年7月1日至9月30日": 3, "113年上半年度": 6, "113年第1季": 3, "113年4月至6月": 3, "113年1月至6月": 6,
	} {
		if got := functionMonths(label); got != months {
			t.Errorf("%s: %d months, want %d", label, got, months)
		}
	}
}
