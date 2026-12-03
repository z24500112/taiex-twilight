package quality

import (
	"context"
	"embed"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"twstock/internal/store"
)

//go:embed seeds/*.json
var seedFS embed.FS

func SaveEvent(ctx context.Context, s *store.Store, ev Event) error {
	if !regexp.MustCompile(`^\d{4,6}[A-Z]?$`).MatchString(ev.Symbol) {
		return nil
	}
	var exists bool
	if e := s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM instruments WHERE symbol=$1 AND kind IN ('stock','etf'))`, ev.Symbol).Scan(&exists); e != nil {
		return e
	}
	if !exists {
		return nil
	}
	evidence, _ := json.Marshal(ev.Evidence)
	_, e := s.DB.Exec(ctx, `INSERT INTO instrument_events(symbol,kind,start_date,resume_date,observed_on,source,source_key,url,reason,evidence)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(source,source_key) DO UPDATE SET start_date=excluded.start_date,resume_date=excluded.resume_date,
 observed_on=excluded.observed_on,url=excluded.url,reason=excluded.reason,evidence=excluded.evidence,fetched_at=now(),revision=nextval('data_revision_seq')
 WHERE (instrument_events.start_date,instrument_events.resume_date,instrument_events.reason,instrument_events.evidence)
 IS DISTINCT FROM (excluded.start_date,excluded.resume_date,excluded.reason,excluded.evidence)
 OR (excluded.source='twse-stopped' AND excluded.observed_on>instrument_events.observed_on)`, ev.Symbol, ev.Kind, ev.Start, ev.Resume, ev.Observed, ev.Source, ev.Key, ev.URL, ev.Reason, evidence)
	if e != nil {
		return e
	}
	if ev.Kind == "listing" && ev.Start != nil {
		_, e = s.DB.Exec(ctx, `UPDATE instruments SET listed_on=$2,updated_at=now() WHERE symbol=$1 AND listed_on IS NULL
 AND NOT EXISTS(SELECT 1 FROM prices WHERE symbol=$1 AND date<$2::date AND volume>0)`, ev.Symbol, *ev.Start)
	}
	if ev.Kind == "delisting" && ev.Start != nil {
		_, e = s.DB.Exec(ctx, `UPDATE instruments SET delisted_on=$2,updated_at=now() WHERE symbol=$1 AND delisted_on IS DISTINCT FROM $2::date
 AND NOT EXISTS(SELECT 1 FROM official_listing_state WHERE symbol=$1)
 AND NOT EXISTS(SELECT 1 FROM prices WHERE symbol=$1 AND date>$2::date AND volume>0)`, ev.Symbol, *ev.Start)
	}
	return e
}
func Seed(ctx context.Context, s *store.Store) error {
	var done bool
	if e := s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM settings WHERE key='quality-seed-20261104')`).Scan(&done); e != nil {
		return e
	}
	if done {
		return nil
	}
	b, e := seedFS.ReadFile("seeds/main-gap-resolution-20261104.json")
	if e != nil {
		return e
	}
	var report struct {
		Date  string           `json:"analysis_date"`
		Items []map[string]any `json:"items"`
	}
	if e = json.Unmarshal(b, &report); e != nil {
		return e
	}
	for _, v := range report.Items {
		symbol := str(v, "symbol")
		var exists bool
		s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM instruments WHERE symbol=$1)`, symbol).Scan(&exists)
		if !exists {
			continue
		}
		seed, _ := json.Marshal(v)
		if _, e = s.DB.Exec(ctx, `INSERT INTO quality_cases(symbol,first_date,origin,seed_evidence) VALUES($1,$2,'audit-20261104',$3) ON CONFLICT(symbol) DO UPDATE SET seed_evidence=excluded.seed_evidence`, symbol, report.Date, seed); e != nil {
			return e
		}
		kind := map[string]string{"terminated": "delisting", "new_listing": "listing", "suspended": "suspension"}[str(v, "category")]
		if kind != "" {
			start := str(v, "effective_date")
			if kind == "suspension" {
				start = str(v, "stop")
			}
			ev := Event{Symbol: symbol, Kind: kind, Start: ptrDate(start), Resume: ptrDate(str(v, "resume")), Observed: report.Date, Source: "verified-audit", Key: "20261104:" + symbol, URL: str(v, "url"), Reason: str(v, "reason"), Evidence: v}
			if kind == "suspension" {
				ev.Evidence["verified_missing_dates"] = v["original_missing_dates"]
			}
			if e = SaveEvent(ctx, s, ev); e != nil {
				return e
			}
		}
	}
	if _, e = Audit(ctx, s, report.Date, nil); e != nil {
		return e
	}
	_, e = s.DB.Exec(ctx, `INSERT INTO settings(key,value) VALUES('quality-seed-20261104','{}') ON CONFLICT DO NOTHING`)
	return e
}
func str(m map[string]any, k string) string { v, _ := m[k].(string); return strings.TrimSpace(v) }
func ptrDate(v string) *string {
	if _, e := time.Parse("2006-01-02", v); e != nil {
		return nil
	}
	return &v
}

var dateRE = regexp.MustCompile(`(\d{3,4})[年/.-](\d{1,2})[月/.-](\d{1,2})`)

func parseDate(v string) *string {
	var y, m, d int
	if p := dateRE.FindStringSubmatch(v); len(p) > 0 {
		y, _ = strconv.Atoi(p[1])
		m, _ = strconv.Atoi(p[2])
		d, _ = strconv.Atoi(p[3])
	} else if len(v) == 7 || len(v) == 8 {
		y, _ = strconv.Atoi(v[:len(v)-4])
		m, _ = strconv.Atoi(v[len(v)-4 : len(v)-2])
		d, _ = strconv.Atoi(v[len(v)-2:])
	} else {
		return nil
	}
	if y < 1911 {
		y += 1911
	}
	return ptrDate(fmt.Sprintf("%04d-%02d-%02d", y, m, d))
}
func fetchJSON(ctx context.Context, s *store.Store, u string, out any) error {
	release, e := s.SourceRequest(ctx, u)
	if e != nil {
		return e
	}
	cooldown := time.Duration(0)
	defer func() { release(cooldown) }()
	req, e := http.NewRequestWithContext(ctx, "GET", u, nil)
	if e != nil {
		return e
	}
	req.Header.Set("User-Agent", "twstock-local/1.0")
	response, e := (&http.Client{Timeout: 20 * time.Second}).Do(req)
	if e != nil {
		return fmt.Errorf("官方來源連線失敗")
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusTooManyRequests {
		cooldown = store.SourceRetryAfter(response.Header.Get("Retry-After"))
		return &store.SourceCooldownError{RetryAfter: cooldown}
	}
	if response.StatusCode != 200 {
		return fmt.Errorf("官方來源 HTTP %d", response.StatusCode)
	}
	if e = json.NewDecoder(io.LimitReader(response.Body, 12<<20)).Decode(out); e != nil {
		return fmt.Errorf("官方來源格式無法解析")
	}
	if f, ok := out.(*tableFeed); ok && len(f.Fields) == 0 && len(f.Tables) == 0 && f.Data == nil {
		return fmt.Errorf("官方來源未回傳預期資料表；保留前次證據")
	}
	return nil
}

type tableFeed struct {
	Tables []struct {
		Title  string   `json:"title"`
		Fields []string `json:"fields"`
		Data   [][]any  `json:"data"`
	} `json:"tables"`
	Fields []string `json:"fields"`
	Data   [][]any  `json:"data"`
}

func (f tableFeed) rows() [][]any {
	if len(f.Tables) > 0 {
		return f.Tables[0].Data
	}
	return f.Data
}
func cell(r []any, i int) string {
	if i >= len(r) {
		return ""
	}
	return strings.TrimSpace(fmt.Sprint(r[i]))
}

// RefreshEvents never discards verified evidence when a remote feed is unavailable.
// Public exchange feeds are shared; reading a stock or changing indicators makes no upstream request.
func RefreshEvents(ctx context.Context, s *store.Store) map[string]string {
	day := store.TaipeiNow().Format("2006-01-02")
	results := map[string]string{}
	run := func(id string, fn func() error) {
		_, _ = s.DB.Exec(ctx, `INSERT INTO quality_sources(id,last_attempt) VALUES($1,now()) ON CONFLICT(id) DO UPDATE SET last_attempt=now()`, id)
		e := fn()
		msg := ""
		if e != nil {
			msg = e.Error()
		}
		results[id] = msg
		_, _ = s.DB.Exec(ctx, `UPDATE quality_sources SET error=$2,last_success=CASE WHEN $2='' THEN now() ELSE last_success END WHERE id=$1`, id, msg)
	}
	save := func(ev Event) error { ev.Observed = day; return SaveEvent(ctx, s, ev) }
	for _, feed := range []struct{ id, url, code, date string }{
		{"twse-companies", "https://openapi.twse.com.tw/v1/opendata/t187ap03_L", "公司代號", "上市日期"},
		{"tpex-companies", "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O", "SecuritiesCompanyCode", "DateOfListing"},
		{"emerging-companies", "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_R", "SecuritiesCompanyCode", "DateOfListing"},
	} {
		run(feed.id, func() error {
			var rows []map[string]any
			if e := fetchJSON(ctx, s, feed.url, &rows); e != nil {
				return e
			}
			if len(rows) == 0 {
				return fmt.Errorf("官方公司名單為空")
			}
			valid := 0
			for _, v := range rows {
				d := parseDate(str(v, feed.date))
				if d == nil {
					continue
				}
				symbol := str(v, feed.code)
				if symbol == "" {
					continue
				}
				valid++
				if e := save(Event{Symbol: symbol, Kind: "listing", Start: d, Source: feed.id, Key: symbol, URL: feed.url, Reason: "官方公司掛牌日期", Evidence: map[string]any{"listing_date": *d}}); e != nil {
					return e
				}
			}
			if valid == 0 {
				return fmt.Errorf("官方公司名單缺少預期代號或掛牌日期欄位")
			}
			return nil
		})
	}
	run("tpex-reductions", func() error {
		start := store.TaipeiNow().AddDate(0, -3, 0).Format("2006/01/02")
		u := "https://www.tpex.org.tw/www/zh-tw/bulletin/revivt?startDate=" + url.QueryEscape(start) + "&endDate=" + url.QueryEscape(strings.ReplaceAll(day, "-", "/"))
		var f tableFeed
		if e := fetchJSON(ctx, s, u, &f); e != nil {
			return e
		}
		re := regexp.MustCompile(`停止買賣日期:</th><td>([^<]+)`)
		for _, r := range f.rows() {
			p := re.FindStringSubmatch(cell(r, 10))
			if len(p) < 2 {
				continue
			}
			d := parseDate(p[1])
			if d == nil {
				continue
			}
			symbol := cell(r, 1)
			if e := save(Event{Symbol: symbol, Kind: "suspension", Start: d, Resume: parseDate(cell(r, 0)), Source: "tpex-reduction", Key: symbol + ":" + *d, URL: "https://www.tpex.org.tw/zh-tw/announce/market/reduction/reference.html", Reason: "減資換發股票停止買賣", Evidence: map[string]any{"row": r}}); e != nil {
				return e
			}
		}
		return nil
	})
	run("tpex-reduction-plan", func() error {
		var f tableFeed
		if e := fetchJSON(ctx, s, "https://www.tpex.org.tw/www/zh-tw/bulletin/decap", &f); e != nil {
			return e
		}
		for _, r := range f.rows() {
			d := parseDate(cell(r, 2))
			if d == nil {
				continue
			}
			symbol := cell(r, 0)
			if e := save(Event{Symbol: symbol, Kind: "suspension", Start: d, Resume: parseDate(cell(r, 6)), Source: "tpex-reduction", Key: symbol + ":" + *d, URL: "https://www.tpex.org.tw/zh-tw/announce/market/reduction.html", Reason: "減資換發股票停止買賣", Evidence: map[string]any{"row": r}}); e != nil {
				return e
			}
		}
		return nil
	})
	run("twse-stopped", func() error {
		var f tableFeed
		u := "https://www.twse.com.tw/rwd/zh/violation/stop?response=json"
		if e := fetchJSON(ctx, s, u, &f); e != nil {
			return e
		}
		if len(f.Tables) == 0 {
			return fmt.Errorf("證交所停止買賣名單缺少報表日期")
		}
		for _, table := range f.Tables {
			if len(table.Data) == 0 {
				continue
			}
			observed := parseDate(table.Title)
			if observed == nil || !strings.Contains(table.Title, "停止買賣") {
				return fmt.Errorf("證交所停止買賣報表日期或標題不符")
			}
			code, begin, cause := slices.Index(table.Fields, "證券代號"), slices.Index(table.Fields, "停止買賣開始日期"), slices.Index(table.Fields, "停止買賣原因")
			if code < 0 || begin < 0 || cause < 0 {
				return fmt.Errorf("證交所停止買賣名單欄位不符")
			}
			for _, r := range table.Data {
				d := parseDate(cell(r, begin))
				symbol := cell(r, code)
				if d == nil || symbol == "" {
					continue
				}
				if err := SaveEvent(ctx, s, Event{Symbol: symbol, Kind: "suspension", Start: d, Observed: *observed, Source: "twse-stopped", Key: symbol + ":" + *d, URL: "https://www.twse.com.tw/zh/listed/violations/stop.html", Reason: cell(r, cause), Evidence: map[string]any{"row": r}}); err != nil {
					return err
				}
			}
		}
		return nil
	})
	run("tpex-stopped", func() error {
		var rows []map[string]any
		u := "https://www.tpex.org.tw/openapi/v1/tpex_cmode"
		if e := fetchJSON(ctx, s, u, &rows); e != nil {
			return e
		}
		for _, r := range rows {
			if strings.ToUpper(str(r, "SuspensionOfTrading")) != "Ｙ" && str(r, "SuspensionOfTrading") != "Y" {
				continue
			}
			symbol := str(r, "SecuritiesCompanyCode")
			if symbol == "" {
				symbol = str(r, "SecuritiesCode")
			}
			observed := parseDate(str(r, "Date"))
			if observed == nil {
				return fmt.Errorf("櫃買停止交易名單缺少資料日期")
			}
			if e := SaveEvent(ctx, s, Event{Symbol: symbol, Kind: "suspension", Observed: *observed, Source: "tpex-stopped", Key: symbol + ":" + *observed, URL: u, Reason: "櫃買中心當日停止交易名單", Evidence: map[string]any{"observed_on": *observed}}); e != nil {
				return e
			}
		}
		return nil
	})
	run("tpex-terminations", func() error {
		u := "https://www.tpex.org.tw/www/zh-tw/bulletin/announcement?startDate=" + url.QueryEscape(store.TaipeiNow().AddDate(0, -3, 0).Format("2006/01/02")) + "&endDate=" + url.QueryEscape(strings.ReplaceAll(day, "-", "/")) + "&cate=all&txtKeyword=" + url.QueryEscape("終止")
		var f tableFeed
		if e := fetchJSON(ctx, s, u, &f); e != nil {
			return e
		}
		code := regexp.MustCompile(`股票代號[：:]\s*(\d{4})`)
		date := regexp.MustCompile(`自(\d{3}年\d{1,2}月\d{1,2}日)起.*終止與`)
		for _, r := range f.rows() {
			title := cell(r, 3)
			c, d := code.FindStringSubmatch(title), date.FindStringSubmatch(title)
			if len(c) < 2 || len(d) < 2 {
				continue
			}
			start := parseDate(d[1])
			if start == nil {
				continue
			}
			base, _ := url.Parse("https://www.tpex.org.tw/zh-tw/announce/market/announce.html")
			link, _ := url.Parse(cell(r, 4))
			if e := save(Event{Symbol: c[1], Kind: "delisting", Start: start, Source: "tpex-announcement", Key: cell(r, 2), URL: base.ResolveReference(link).String(), Reason: title, Evidence: map[string]any{"title": title}}); e != nil {
				return e
			}
		}
		return nil
	})
	run("twse-reductions", func() error {
		u := "https://www.twse.com.tw/rwd/zh/announcement/announcement?startDate=" + store.TaipeiNow().AddDate(0, -3, 0).Format("20060102") + "&endDate=" + strings.ReplaceAll(day, "-", "") + "&keyword=" + url.QueryEscape("減資") + "&response=json"
		var f tableFeed
		if e := fetchJSON(ctx, s, u, &f); e != nil {
			return e
		}
		code := regexp.MustCompile(`代號[：:]\s*(\d{4})`)
		stop := regexp.MustCompile(`舊股票停止在市場買賣日期：自(\d+年\d+月\d+日)`)
		resume := regexp.MustCompile(`新股票上市開始買賣暨舊股票終止上市日期：(\d+年\d+月\d+日)`)
		for _, r := range f.rows() {
			c := code.FindStringSubmatch(cell(r, 3))
			if len(c) < 2 {
				continue
			}
			key := cell(r, 4)
			var exists bool
			s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM instrument_events WHERE source='twse-announcement' AND source_key=$1)`, key).Scan(&exists)
			if exists {
				continue
			}
			var detail tableFeed
			if e := fetchJSON(ctx, s, "https://www.twse.com.tw/rwd/zh/announcement/announcement_detail?id="+url.QueryEscape(key)+"&response=json", &detail); e != nil {
				return e
			}
			if len(detail.Data) == 0 {
				continue
			}
			body := cell(detail.Data[0], 5)
			a, b := stop.FindStringSubmatch(body), resume.FindStringSubmatch(body)
			if len(a) < 2 || len(b) < 2 {
				continue
			}
			if e := save(Event{Symbol: c[1], Kind: "suspension", Start: parseDate(a[1]), Resume: parseDate(b[1]), Source: "twse-announcement", Key: key, URL: "https://www.twse.com.tw/zh/announcement/announcement/detail.html?" + key, Reason: "減資換發股票停止買賣", Evidence: map[string]any{"announcement": body}}); e != nil {
				return e
			}
		}
		return nil
	})
	run("finmind-events", func() error {
		rows, e := s.JSON(ctx, `SELECT jsonb_build_object('dataset',dataset,'payload',payload) FROM dataset_records WHERE dataset IN ('TaiwanStockDelisting','TaiwanStockSuspended')`)
		if e != nil {
			return e
		}
		for _, r := range rows {
			payload, _ := r["payload"].(map[string]any)
			if e := SaveFinMindEvent(ctx, s, str(r, "dataset"), payload); e != nil {
				return e
			}
		}
		return nil
	})
	// Actual later trading is evidence of resumption, not absence from a current list.
	_, _ = s.DB.Exec(ctx, `UPDATE instrument_events ev SET resume_date=(SELECT min(date) FROM prices p WHERE p.symbol=ev.symbol AND p.volume>0 AND p.date>COALESCE(ev.start_date,ev.observed_on)),revision=nextval('data_revision_seq')
 WHERE ev.kind='suspension' AND ev.resume_date IS NULL AND EXISTS(SELECT 1 FROM prices p WHERE p.symbol=ev.symbol AND p.volume>0 AND p.date>COALESCE(ev.start_date,ev.observed_on))`)
	return results
}

// FinMind's date is the suspension effective date, not a publication date.
func SaveFinMindEvent(ctx context.Context, s *store.Store, dataset string, p map[string]any) error {
	kind := "delisting"
	if dataset == "TaiwanStockSuspended" {
		kind = "suspension"
	}
	start := parseDate(str(p, "date"))
	if start == nil {
		return fmt.Errorf("FinMind 事件缺少有效生效日期")
	}
	symbol := str(p, "stock_id")
	return SaveEvent(ctx, s, Event{Symbol: symbol, Kind: kind, Start: start, Resume: parseDate(str(p, "resumption_date")), Observed: store.TaipeiNow().Format("2006-01-02"), Source: "finmind-events", Key: dataset + ":" + symbol + ":" + *start, URL: "https://finmind.github.io/tutor/TaiwanMarket/Technical/", Reason: "FinMind 官方交易事件", Evidence: p})
}
