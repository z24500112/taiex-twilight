package provider

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
)

func TestEmergingHistoricalTotalIssuedShares(t *testing.T) {
	fixture, err := os.ReadFile("testdata/emerging-shares-20211108.json")
	if err != nil {
		t.Fatal(err)
	}
	response := strings.TrimPrefix(string(fixture), "\ufeff")
	c := NewOfficial()
	c.HTTP = &http.Client{Transport: officialTestTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path != "/www/zh-tw/emerging/dss005" || r.URL.Query().Get("date") != "2021/11/08" {
			t.Errorf("wrong historical shares request: %s", r.URL)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(response)), Header: http.Header{}}, nil
	})}
	rows, err := c.EmergingShares(context.Background(), "2021-11-08")
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, row := range rows {
		if S(row, "stock_id") == "3168" {
			found = true
			if *I(row, "發行股數") != 69399649 {
				t.Fatal("must use total issued shares including private placement", row)
			}
		}
	}
	if !found {
		t.Fatal("historical fixture stock missing")
	}
	response = strings.ReplaceAll(response, "20211108", "20211109")
	if _, err = c.EmergingShares(context.Background(), "2021-11-08"); err == nil {
		t.Fatal("accepted current or wrong-date shares")
	}
	response = strings.ReplaceAll(strings.TrimPrefix(string(fixture), "\ufeff"), "發行股數", "發行張數")
	if _, err = c.EmergingShares(context.Background(), "2021-11-08"); err == nil {
		t.Fatal("accepted unexpected unit")
	}
}

func TestEmergingTransferDayZeroShares(t *testing.T) {
	fixture, err := os.ReadFile("testdata/emerging-shares-20260610.json")
	if err != nil {
		t.Fatal(err)
	}
	c := NewOfficial()
	c.HTTP = &http.Client{Transport: officialTestTransport(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(fixture))), Header: http.Header{}}, nil
	})}
	rows, err := c.EmergingShares(context.Background(), "2026-06-10")
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, row := range rows {
		if S(row, "stock_id") == "7763" {
			found = true
			if n := I(row, "發行股數"); n == nil || *n != 0 {
				t.Fatal("explicit unavailable denominator must remain zero in raw evidence")
			}
		}
	}
	if !found || len(rows) < 300 {
		t.Fatal("one unavailable denominator blocked other stocks", len(rows))
	}
}

type officialTestTransport func(*http.Request) (*http.Response, error)

func TestEmergingSharesUnavailableDashDoesNotRejectWholeDay(t *testing.T) {
	fixture, err := os.ReadFile("testdata/emerging-shares-20221005.json")
	if err != nil {
		t.Fatal(err)
	}
	var body map[string]any
	if err = json.Unmarshal([]byte(strings.TrimPrefix(string(fixture), "\ufeff")), &body); err != nil {
		t.Fatal(err)
	}
	data := body["tables"].([]any)[0].(map[string]any)["data"].([]any)
	var target []any
	for _, r := range data {
		cells := r.([]any)
		if cells[0] == "6855" {
			target = cells
		}
	}
	if target == nil || target[2] != "-" {
		t.Fatal("missing live fixture evidence")
	}
	c := NewOfficial()
	c.HTTP = &http.Client{Transport: officialTestTransport(func(r *http.Request) (*http.Response, error) {
		encoded, _ := json.Marshal(body)
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(encoded))), Header: http.Header{}}, nil
	})}
	rows, err := c.EmergingShares(context.Background(), "2022-10-05")
	if err != nil || len(rows) != len(data) {
		t.Fatal("unavailable stock blocked valid stock rows", len(rows), err)
	}
	for _, row := range rows {
		if S(row, "stock_id") == "6855" && (S(row, "發行股數") != "-" || I(row, "發行股數") != nil) {
			t.Fatal("unavailable shares must remain missing", row)
		}
	}
	for _, invalid := range []string{"-1", "invalid", ""} {
		target[2] = invalid
		if _, err = c.EmergingShares(context.Background(), "2022-10-05"); err == nil {
			t.Fatalf("accepted malformed shares %q", invalid)
		}
	}
}

func (f officialTestTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestEmergingPriceArchiveRetainsOddLotsAndUnavailableValues(t *testing.T) {
	fixture, err := os.ReadFile("testdata/emerging-price-20240529.json")
	if err != nil {
		t.Fatal(err)
	}
	response := string(fixture)
	c := NewOfficial()
	c.HTTP = &http.Client{Transport: officialTestTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path != "/www/zh-tw/emerging/des010" || r.URL.Query().Get("date") != "2024/05/29" {
			t.Errorf("unexpected emerging price request: %s", r.URL)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(response)), Header: http.Header{}}, nil
	})}
	rows, err := c.Daily(context.Background(), "emerging", "2024-05-29", false)
	if err != nil {
		t.Fatal(err)
	}
	found, missing := false, false
	for _, r := range rows {
		if S(r, "stock_id") == "6939" {
			found = true
			if *I(r, "成交股數") != 1 || *I(r, "成交筆數") != 1 || *N(r, "收盤") != 42.3 || *N(r, "前日均價") != 40.68 || N(r, "開盤") != nil {
				t.Fatal("one share must survive; prior average is not open", r)
			}
		}
		if S(r, "成交量") == "-" {
			missing = true
			if I(r, "成交股數") != nil || N(r, "收盤") != nil {
				t.Fatal("dash must not become a fabricated price or zero volume", r)
			}
		}
	}
	if !found || !missing {
		t.Fatal("fixture did not exercise explicit trade and unavailable rows")
	}
	response = strings.ReplaceAll(string(fixture), "20240529", "20240530")
	if _, err = c.Daily(context.Background(), "emerging", "2024-05-29", false); err == nil {
		t.Fatal("wrong source date accepted")
	}
	response = strings.ReplaceAll(string(fixture), "成交量", "成交仟股")
	if _, err = c.Daily(context.Background(), "emerging", "2024-05-29", false); err == nil {
		t.Fatal("unit change accepted")
	}
}

func TestPSBOfficialHTTPAndUnits(t *testing.T) {
	fixture, err := os.ReadFile("testdata/psb-20231101.json")
	if err != nil {
		t.Fatal(err)
	}
	response := string(fixture)
	hits := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		if r.URL.Path != "/www/zh-tw/psb/stkQuote" || r.URL.Query().Get("date") != "2023/11/01" || r.URL.Query().Get("response") != "json" {
			t.Errorf("unexpected contract: %s", r.URL)
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(response))
	}))
	defer server.Close()
	target, _ := url.Parse(server.URL)
	c := NewOfficial()
	c.HTTP = &http.Client{Transport: officialTestTransport(func(r *http.Request) (*http.Response, error) {
		r = r.Clone(r.Context())
		u := *r.URL
		r.URL = &u
		r.URL.Scheme = target.Scheme
		r.URL.Host = target.Host
		return http.DefaultTransport.RoundTrip(r)
	})}
	rows, err := c.Daily(context.Background(), "psb", "2023-11-01", false)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, r := range rows {
		if S(r, "stock_id") == "6912" {
			found = true
			if *I(r, "成交股數") != 26000 || *I(r, "成交金額(元)") != 181240 {
				t.Fatal("unit drift", r)
			}
		}
	}
	if !found || hits != 1 {
		t.Fatal("fixture/path not exercised", found, hits)
	}
	response = strings.ReplaceAll(string(fixture), "20231101", "20231102")
	if _, err = c.Daily(context.Background(), "psb", "2023-11-01", false); err == nil {
		t.Fatal("accepted wrong date")
	}
	response = strings.ReplaceAll(string(fixture), "成交股數", "成交仟股")
	if _, err = c.Daily(context.Background(), "psb", "2023-11-01", false); err == nil {
		t.Fatal("accepted rounded thousand-share unit")
	}
	response = `{"date":"20231101","stat":"來源暫時異常","tables":[]}`
	if _, err = c.Daily(context.Background(), "psb", "2023-11-01", false); err == nil {
		t.Fatal("classified failed source as no data")
	}
	var body map[string]any
	if err = json.Unmarshal(fixture, &body); err != nil {
		t.Fatal(err)
	}
	rows, err = parseOfficial(body, "psb", "2023-11-01", false)
	if err != nil || len(rows) == 0 {
		t.Fatal(err)
	}
}

func TestTPEXGroupedHeaders(t *testing.T) {
	fields := []any{"代號", "名稱"}
	for i := 0; i < 7; i++ {
		fields = append(fields, "買進股數", "賣出股數", "買賣超股數")
	}
	fields = append(fields, "三大法人買賣超股數合計")
	cells := []any{"8299", "群聯", "1922086", "1678729", "243357", "0", "0", "0", "1922086", "1678729", "243357", "25872", "0", "25872", "18200", "10000", "8200", "104379", "41247", "63132", "122579", "51247", "71332", "340561"}
	body := map[string]any{"tables": []any{map[string]any{"fields": fields, "data": []any{cells}}}}
	rows, e := parseOfficial(body, "tpex", "2026-10-27", true)
	if e != nil {
		t.Fatal(e)
	}
	r := rows[0]
	if *I(r, "投信買進股數") != 25872 || *I(r, "外資合計買進股數") != 1922086 || *I(r, "自營商合計賣出股數") != 51247 {
		t.Fatal(r)
	}
	fields = append(fields, "unexpected")
	body["tables"] = []any{map[string]any{"fields": fields, "data": []any{cells}}}
	if _, e = parseOfficial(body, "tpex", "2026-10-27", true); e == nil {
		t.Fatal("must reject changed schema")
	}
}
