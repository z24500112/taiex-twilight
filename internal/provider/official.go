package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
	"twstock/internal/store"
)

type Official struct {
	HTTP  *http.Client
	Store *store.Store
}

func NewOfficial() *Official                        { return &Official{HTTP: &http.Client{Timeout: 40 * time.Second}} }
func NewOfficialWithStore(s *store.Store) *Official { o := NewOfficial(); o.Store = s; return o }
func (o *Official) get(ctx context.Context, address string) (map[string]any, error) {
	cooldown := time.Duration(0)
	if o.Store != nil {
		release, e := o.Store.SourceRequest(ctx, address)
		if e != nil {
			return nil, e
		}
		defer func() { release(cooldown) }()
	}
	req, _ := http.NewRequestWithContext(ctx, "GET", address, nil)
	req.Header.Set("User-Agent", "TWStock-Local/1.0")
	res, e := o.HTTP.Do(req)
	if e != nil {
		return nil, fmt.Errorf("官方資料連線失敗")
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusTooManyRequests {
		cooldown = store.SourceRetryAfter(res.Header.Get("Retry-After"))
		return nil, &store.SourceCooldownError{RetryAfter: cooldown}
	}
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("官方資料 HTTP %d", res.StatusCode)
	}
	var out map[string]any
	e = json.NewDecoder(io.LimitReader(res.Body, 32<<20)).Decode(&out)
	return out, e
}

// Daily provides an explicit official-source fallback and cross-check, never a hidden replacement.
func (o *Official) Daily(ctx context.Context, market, date string, institutional bool) ([]map[string]any, error) {
	var address string
	compact := strings.ReplaceAll(date, "-", "")
	slash := strings.ReplaceAll(date, "-", "/")
	if market == "twse" {
		if institutional {
			address = "https://www.twse.com.tw/rwd/zh/fund/T86?date=" + compact + "&selectType=ALLBUT0999&response=json"
		} else {
			address = "https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=" + compact + "&type=ALLBUT0999&response=json"
		}
	} else if market == "tpex" {
		if institutional {
			address = "https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade?type=Daily&sect=EW&date=" + url.QueryEscape(slash) + "&response=json"
		} else {
			address = "https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes?date=" + url.QueryEscape(slash) + "&response=json"
		}
	} else if market == "psb" && !institutional {
		address = "https://www.tpex.org.tw/www/zh-tw/psb/stkQuote?date=" + url.QueryEscape(slash) + "&response=json"
	} else if market == "emerging" && !institutional {
		address = "https://www.tpex.org.tw/www/zh-tw/emerging/des010?date=" + url.QueryEscape(slash) + "&response=json"
	} else {
		return nil, fmt.Errorf("官方補抓僅支援上市與上櫃")
	}
	body, e := o.get(ctx, address)
	if e != nil {
		return nil, e
	}
	if S(body, "date") != compact || !strings.EqualFold(S(body, "stat"), "ok") {
		return nil, fmt.Errorf("官方回應日期或狀態不符，保留缺口")
	}
	return parseOfficial(body, market, date, institutional)
}

func (o *Official) Shares(ctx context.Context, date string) ([]map[string]any, error) {
	body, err := o.get(ctx, "https://www.twse.com.tw/rwd/zh/fund/MI_QFIIS?date="+strings.ReplaceAll(date, "-", "")+"&selectType=ALLBUT0999&response=json")
	if err != nil {
		return nil, err
	}
	return parseOfficial(body, "twse", date, false)
}

// The foreign ownership archive contains historical total issued shares.
// The emerging price report can exclude privately placed shares; it must not
// replace this denominator (3168 on 2021-11-08: 69,399,649 vs 49,399,649).
func (o *Official) EmergingShares(ctx context.Context, date string) ([]map[string]any, error) {
	compact := strings.ReplaceAll(date, "-", "")
	body, err := o.get(ctx, "https://www.tpex.org.tw/www/zh-tw/emerging/dss005?date="+url.QueryEscape(strings.ReplaceAll(date, "-", "/"))+"&response=json")
	if err != nil {
		return nil, err
	}
	if S(body, "date") != compact || !strings.EqualFold(S(body, "stat"), "ok") {
		return nil, fmt.Errorf("興櫃股數回應日期或狀態不符，保留缺口")
	}
	tables, _ := body["tables"].([]any)
	if len(tables) != 1 {
		return nil, fmt.Errorf("興櫃股數回應資料表不符，停止解析")
	}
	table, _ := tables[0].(map[string]any)
	fields, _ := table["fields"].([]any)
	if len(fields) != 8 || fields[0] != "證券代號" || fields[2] != "發行股數" || fields[6] != "持有股數" {
		return nil, fmt.Errorf("興櫃股數欄位或單位已變更，停止解析")
	}
	rows, err := parseOfficial(body, "emerging_shares", date, false)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		// A dash is an explicit unavailable value in the archive (6855,
		// 2022-10-05). Preserve it for the writer's missing-value handling;
		// one missing denominator must not reject the other stocks that day.
		if strings.TrimSpace(S(row, "發行股數")) == "-" {
			continue
		}
		// The official table may explicitly publish 0 on the final day before
		// a transfer (7763, 2026-06-10). Keep its raw evidence, but the writer
		// must not use it as an effective capital denominator.
		if issued := I(row, "發行股數"); issued == nil || *issued < 0 {
			return nil, fmt.Errorf("興櫃歷史發行股數無效，停止保存")
		}
	}
	return rows, nil
}

func parseOfficial(body map[string]any, market, date string, institutional bool) ([]map[string]any, error) {
	out := []map[string]any{}
	tables, _ := body["tables"].([]any)
	if fields, ok := body["fields"]; ok {
		tables = append(tables, map[string]any{"fields": fields, "data": body["data"]})
	}
	for _, v := range tables {
		t, ok := v.(map[string]any)
		if !ok {
			continue
		}
		fs, _ := t["fields"].([]any)
		data, _ := t["data"].([]any)
		if market == "emerging" {
			for index, want := range map[int]string{0: "證券代號", 4: "日均價", 5: "前日均價", 6: "漲跌", 8: "最高", 9: "最低", 10: "最後", 11: "成交量", 12: "成交金額", 13: "筆數"} {
				if len(fs) != 17 || fs[index] != want {
					return nil, fmt.Errorf("興櫃行情欄位或單位已變更，停止解析")
				}
			}
		}
		if market == "psb" && len(data) > 0 {
			// Do not accept the monthly endpoint's rounded thousands, or the
			// regular-board table which excludes odd-lot transactions.
			for index, want := range map[int]string{0: "代號", 2: "收盤", 4: "開盤", 5: "最高", 6: "最低", 8: "成交股數", 9: "成交金額(元)", 10: "成交筆數", 15: "發行股數"} {
				if index >= len(fs) || fs[index] != want {
					return nil, fmt.Errorf("戰略新板行情欄位或單位已變更，停止解析")
				}
			}
		}
		if market == "tpex" && institutional && len(data) > 0 && len(fs) != 24 {
			return nil, fmt.Errorf("櫃買法人表欄位已變更，停止解析")
		}
		for _, r := range data {
			cells, ok := r.([]any)
			if !ok {
				continue
			}
			if (market == "psb" || market == "emerging") && len(cells) != len(fs) {
				return nil, fmt.Errorf("戰略新板行情欄位不完整，停止解析")
			}
			m := map[string]any{}
			for i, f := range fs {
				if i < len(cells) {
					key := strings.ReplaceAll(fmt.Sprint(f), " ", "")
					key = strings.ReplaceAll(key, "\n", "")
					m[key] = cells[i]
				}
			}
			if market == "tpex" && institutional && len(cells) >= 24 {
				// TPEx has grouped, repeated headers: foreign total 8/9, trust 11/12, dealer total 20/21.
				m["外資合計買進股數"], m["外資合計賣出股數"] = cells[8], cells[9]
				m["投信買進股數"], m["投信賣出股數"] = cells[11], cells[12]
				m["自營商合計買進股數"], m["自營商合計賣出股數"] = cells[20], cells[21]
			}
			symbol := S(m, "證券代號")
			if symbol == "" {
				symbol = S(m, "代號")
			}
			if symbol == "" {
				continue
			}
			m["stock_id"] = strings.TrimSpace(symbol)
			m["date"] = date
			if market == "emerging" {
				// The archive publishes last trade, not an opening price. Values
				// are shares/TWD; a dash is unavailable, never zero trades.
				m["收盤"], m["成交股數"], m["成交筆數"] = m["最後"], m["成交量"], m["筆數"]
			}
			out = append(out, m)
		}
	}
	return out, nil
}
