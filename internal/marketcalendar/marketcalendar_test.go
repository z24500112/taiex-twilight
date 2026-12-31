package marketcalendar

import (
	"context"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"twstock/internal/store"
)

// pages answers the sources' addresses with what they said (testdata: the
// real pages, cut to what is read).
type pages struct {
	t       *testing.T
	answers map[string]string // by a part of the address
	asked   []string
}

func (p *pages) RoundTrip(r *http.Request) (*http.Response, error) {
	address := r.URL.String()
	p.asked = append(p.asked, address)
	best := ""
	for part := range p.answers {
		if strings.Contains(address, part) && len(part) > len(best) {
			best = part
		}
	}
	status, body := 200, p.answers[best]
	if best == "" {
		status = 503
	}
	return &http.Response{StatusCode: status, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body)), Request: r}, nil
}

func file(t *testing.T, name string) string {
	t.Helper()
	raw, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func realPages(t *testing.T) *pages {
	p := &pages{t: t, answers: map[string]string{
		"nds.html": file(t, "work-none.html"), "newsList": `{"stat":"ok","data":[]}`, "newsDetail": `{"stat":"ok","date":"202610222010"}`,
		"TWT48U_ALL": file(t, "dividends-twse.json"), "tpex_exright_prepost": file(t, "dividends-tpex.json"),
		"holidaySchedule?date=2028": `{"stat":"ok","data":[]}`}}
	for _, year := range []string{"2021", "2022", "2023", "2024", "2025", "2026", "2027"} {
		p.answers["holidaySchedule?date="+year] = file(t, "schedule-"+year+".json")
	}
	return p
}

func (p *pages) source() Source { return Source{HTTP: &http.Client{Transport: p}} }

func TestScheduleReadsEveryYear(t *testing.T) {
	names := map[string]Closure{}
	for year := FirstYear; year <= 2027; year++ {
		list, err := realPages(t).source().Schedule(context.Background(), year)
		if err != nil || len(list) < 10 {
			t.Fatal(year, len(list), err)
		}
		for _, c := range list {
			names[c.Date] = c
		}
	}
	for date, want := range map[string][2]string{
		"2021-02-05": {KindOpen, "農曆春節前最後交易日"}, // the next two rows have the same name and are closed
		"2021-02-08": {KindSettlement, "不交易，只辦交割"},
		"2021-02-09": {KindSettlement, "不交易，只辦交割"},
		"2021-02-10": {KindNewYear, "農曆除夕前一日（調整放假）"},
		"2021-02-15": {KindNewYear, "農曆春節（補假）"},
		"2021-04-02": {KindHoliday, "兒童節 民族掃墓節"},
		"2021-04-05": {KindHoliday, "兒童節 民族掃墓節（補假）"},
		"2021-09-20": {KindHoliday, "中秋節（調整放假）"},
		"2021-09-21": {KindHoliday, "中秋節"},
		"2021-12-31": {KindHoliday, "中華民國開國紀念日（補假）"},
		"2022-01-28": {KindSettlement, "不交易，只辦交割"},
		"2023-01-17": {KindOpen, "農曆春節前最後交易日"}, // its note tells of the days after
		"2024-02-07": {KindSettlement, "不交易，只辦交割"},
		"2024-02-12": {KindNewYear, "農曆春節"},
		"2024-02-14": {KindNewYear, "農曆春節（補假）"},
		"2025-05-30": {KindHoliday, "端午節（補假）"},
		"2027-02-11": {KindOpen, "農曆春節後開始交易日"},
		"2027-03-01": {KindHoliday, "和平紀念日（補假）"},
		"2027-12-31": {KindHoliday, "中華民國開國紀念日（補假）"},
	} {
		if got := names[date]; got.Kind != want[0] || got.Name != want[1] {
			t.Errorf("%s: %q %q, want %q", date, got.Kind, got.Name, want)
		}
	}
	if note := names["2024-02-10"].Note; strings.ContainsAny(note, "<\n") {
		t.Error("the note kept its markup:", note)
	}
}

func TestNotices(t *testing.T) {
	p := realPages(t)
	p.answers["newsList"] = file(t, "news.json")
	list, err := p.source().Notices(context.Background(), time.Date(2019, 1, 1, 0, 0, 0, 0, Taipei), time.Date(2026, 12, 31, 0, 0, 0, 0, Taipei))
	if err != nil {
		t.Fatal(err)
	}
	dates := []string{}
	for _, n := range list {
		if n.ID == "" {
			t.Error("no address for", n.Date)
		}
		dates = append(dates, n.Date)
	}
	slices.Sort(dates)
	// Every typhoon's day; none of the notices of a planned holiday.
	if got := strings.Join(dates, " "); got != "2019-08-09 2019-09-30 2023-08-03 2024-07-24 2024-07-25 2024-10-02 2024-10-03 2024-10-31 2026-07-10 2026-10-23" {
		t.Fatal(got)
	}
	if at, err := p.source().Published(context.Background(), "x"); err != nil || at.Format("01-02 15:04") != "10-22 20:10" {
		t.Fatal(at, err)
	}
}

func TestWork(t *testing.T) {
	page := func(lines ...string) string {
		text := `<div class="Header_YMD">115年 10月 22日 天然災害停止上班及上課情形</div>`
		for _, l := range lines {
			city, rest, _ := strings.Cut(l, "|")
			text += `<TR><TD headers='city_Name' vAlign=center><FONT >` + city + `</FONT></TD><TD headers='StopWorkSchool_Info'>`
			for _, x := range strings.Split(rest, "|") {
				text += `<FONT color=#FF0000 >` + x + `  </FONT><br>`
			}
			text += `</TD></TR>`
		}
		return text
	}
	for _, c := range []struct {
		name, page string
		want       Work
	}{
		{"both days", file(t, "work-20240724.html"), Work{"2024-07-24", true, true}},
		// A school of the city stays closed the day after.
		{"a school tomorrow", file(t, "work-20241031.html"), Work{"2024-10-31", true, false}},
		{"today", file(t, "work-20261023.html"), Work{"2026-10-23", true, false}},
		{"nothing", file(t, "work-none.html"), Work{"2026-12-31", false, false}},
		{"the evening before", page("新北市|明天停止上班、停止上課。", "臺北市|明天停止上班、停止上課。"), Work{"2026-10-22", false, true}},
		{"other cities", page("新北市|明天停止上班、停止上課。", "臺北市|明天照常上班、照常上課。"), Work{"2026-10-22", false, false}},
		{"schools alone", page("臺北市|明天照常上班、停止上課。"), Work{"2026-10-22", false, false}},
		{"a district", page("臺北市|今天照常上班、照常上課。|北投區:明天停止上班、停止上課。"), Work{"2026-10-22", false, false}},
		{"the morning", page("臺北市|明天上午停止上班、停止上課。"), Work{"2026-10-22", false, true}},
		{"the afternoon", page("臺北市|今天下午停止上班、停止上課。"), Work{"2026-10-22", false, false}},
		{"from an hour on", page("臺北市|今天中午12:00起停止上班、停止上課。"), Work{"2026-10-22", false, false}},
		{"a measure reached, not announced", page("臺北市|明天已達停止上班及上課標準。"), Work{"2026-10-22", false, false}},
	} {
		if got, err := parseWork(c.page); err != nil || got != c.want {
			t.Errorf("%s: %+v %v", c.name, got, err)
		}
	}
	if _, err := parseWork("<html>維護中</html>"); err == nil {
		t.Error("a page of another kind")
	}
}

func TestTyphoonName(t *testing.T) {
	for want, titles := range map[string][]string{
		"巴威":  {"颱風巴威來襲 證交所：台股7月10日休市", "巴威颱風來襲 台北股匯、期貨休市一天", "台股因颱風來襲 7月10日休市一天", "巴威颱風假台股休市！夜盤、美股大漲股民哀號"},
		"薔琵":  {"薔琵颱風來襲 台北股市23日休市1天", "證交所宣布因颱風來襲台股明休市 光復節連假休市變四天", "北北基放颱風假了！證交所宣布台股連休四天", "受薔琵颱風影響 台股明休市", "颱風天台股休市嗎？停班停課與交易規則"},
		"山陀兒": {"山陀兒颱風來襲 台股今休市", "受山陀兒颱風影響 除權息順延", "颱風山陀兒逼近 台股休市"},
		"康芮":  {"強颱康芮來襲", "受康芮颱風影響，原訂活動延期", "康芮颱風 股匯市休市"},
		"":    {"台股因颱風休市一天", "颱風天台股休市嗎", "颱風天台股休市規則", "明天放颱風假 台股休市", "北市放颱風假 台股休市", "巴威颱風生成"},
	} {
		if got := namedIn(titles); got != want {
			t.Errorf("%q, want %q", got, want)
		}
	}
}

func TestForecasts(t *testing.T) {
	list, err := realPages(t).source().Forecasts(context.Background(), "twse")
	if err != nil || len(list) != 18 {
		t.Fatal(len(list), err)
	}
	i := slices.IndexFunc(list, func(f Forecast) bool { return f.Symbol == "00406A" })
	if f := list[i]; f.Date != "2027-01-04" || f.Kind != "息" || f.Cash == nil || *f.Cash != 0.138 || f.Stock != nil {
		t.Fatalf("%+v", f)
	}
	if list, err = realPages(t).source().Forecasts(context.Background(), "tpex"); err != nil || len(list) != 23 || list[0].Kind != "息" {
		t.Fatal(len(list), err)
	}
}

func testStore(t *testing.T) *store.Store {
	t.Helper()
	address := os.Getenv("TEST_DATABASE_URL")
	if address == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	return openTestStore(t, address)
}

func filled(t *testing.T) (*store.Store, *pages, *Keeper, func(string)) {
	s, p := testStore(t), realPages(t)
	now := time.Time{}
	k := &Keeper{S: s, Source: p.source(), Now: func() time.Time { return now }}
	return s, p, k, func(clock string) {
		t.Helper()
		var err error
		if now, err = time.ParseInLocation("2006-01-02 15:04", clock, Taipei); err != nil {
			t.Fatal(err)
		}
	}
}

func polled(t *testing.T, k *Keeper) {
	t.Helper()
	for name, err := range k.Poll(context.Background()) {
		if err != nil {
			t.Fatal(name, err)
		}
	}
}

func load(t *testing.T, s *store.Store, from, to string) *Calendar {
	t.Helper()
	a, _ := time.Parse(time.DateOnly, from)
	b, _ := time.Parse(time.DateOnly, to)
	c, err := Load(context.Background(), s, a, b)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// Every weekday since 2021 the site's own calendar has no trading on, from the
// days that have prices (testdata/closed-weekdays.txt), is closed here, and no
// other one.
func TestCalendarMatchesTheDaysTraded(t *testing.T) {
	s, _, k, at := filled(t)
	at("2026-12-31 18:00")
	polled(t, k)
	want := strings.Fields(file(t, "closed-weekdays.txt"))
	got := []string{}
	for _, d := range load(t, s, "2021-01-01", "2026-12-31").Days("2021-01-01", "2026-12-31") {
		if d.Open == nil {
			t.Fatal("unknown", d.Date)
		}
		on, _ := time.Parse(time.DateOnly, d.Date)
		if !*d.Open && !isWeekend(on) {
			got = append(got, d.Date)
			if d.Name == "" || d.Kind == "" {
				t.Error("no reason for", d.Date)
			}
		} else if *d.Open && isWeekend(on) {
			t.Error("open on a weekend", d.Date)
		}
	}
	if len(want) != 110 || !slices.Equal(got, want) {
		t.Fatalf("%d days, want %d:\n%v\n%v", len(got), len(want), got, want)
	}
	// The year not published yet is unknown, but for its weekends.
	c := load(t, s, "2027-12-01", "2028-01-31")
	if d, _ := c.Day("2028-01-03"); d.Open != nil || c.Trades("2027-12-31") != "" {
		t.Error("2028 is not published", d)
	}
}

// 2026-10-22 as it went: 臺北市 before the exchange, the exchange before the
// headlines.
func TestATyphoonFromTheEveningBefore(t *testing.T) {
	ctx := context.Background()
	s, p, k, at := filled(t)
	read := func(q string) (out string) {
		t.Helper()
		if err := s.DB.QueryRow(ctx, q).Scan(&out); err != nil {
			t.Fatal(q, err)
		}
		return
	}
	work := func(day, today, tomorrow string) {
		p.answers["nds.html"] = `<div class="Header_YMD">` + day + ` 天然災害</div><TR><TD headers='city_Name'><FONT >臺北市</FONT></TD><TD headers='x'><FONT >` + today + `</FONT><br><FONT >` + tomorrow + `</FONT></TD></TR>`
	}
	if _, err := s.DB.Exec(ctx, `DELETE FROM market_closures WHERE date='2026-10-23'; INSERT INTO market_calendar(date,is_open,source) VALUES('2026-10-23',true,'國內市場年度休市表＋臺指期交易規則')`); err != nil {
		t.Fatal(err)
	}
	work("115年 10月 22日", "今天照常上班、照常上課。", "明天照常上班、照常上課。")
	at("2026-10-22 18:00")
	polled(t, k)
	c := load(t, s, "2026-10-01", "2026-10-31")
	if text := c.Summary("2026-10-22"); text.Text != "今天正常交易" || text.Next == nil || text.Next.Text != "10/26（一）光復節休市，10/27（二）開盤" {
		t.Fatalf("%+v", text)
	}

	work("115年 10月 22日", "今天照常上班、照常上課。", "明天停止上班、停止上課。")
	at("2026-10-22 18:05")
	polled(t, k) // not asked again within ten minutes
	if n := read(`SELECT count(*)::text FROM market_closures WHERE date='2026-10-23'`); n != "0" {
		t.Fatal("asked too often")
	}
	at("2026-10-22 19:40")
	polled(t, k)
	d, _ := load(t, s, "2026-10-01", "2026-10-31").Day("2026-10-23")
	if !d.Expected || !*d.Open || d.Kind != KindDisaster {
		t.Fatalf("%+v", d)
	}
	if text := load(t, s, "2026-10-01", "2026-10-31").Summary("2026-10-22").Next.Text; text != "10/23（五）預計因天然災害休市，等證交所公告" {
		t.Fatal(text)
	}
	// The rest of the site waits for the exchange.
	if n := read(`SELECT count(*)::text FROM market_holidays WHERE date='2026-10-23'`); n != "0" {
		t.Fatal("closed before the exchange said so")
	}

	p.answers["newsList"] = `{"stat":"ok","data":[[1,"臺灣證券交易所集中交易市場115年10月23日休市一天","115年10月22日","abc","def"]]}`
	at("2026-10-22 20:15")
	polled(t, k)
	c = load(t, s, "2026-10-01", "2026-10-31")
	d, _ = c.Day("2026-10-23")
	if d.Expected || *d.Open || d.Name != "天然災害" || d.AnnouncedAt == nil || d.AnnouncedAt.In(Taipei).Format("15:04") != "20:10" || !strings.HasSuffix(d.URL, "content.html?abc") {
		t.Fatalf("%+v", d)
	}
	for _, q := range []string{
		`SELECT description FROM market_holidays WHERE date='2026-10-23'`,
		`SELECT CASE WHEN is_open THEN '' ELSE source END FROM calendar WHERE date='2026-10-23' AND market='all'`,
		`SELECT CASE WHEN is_open THEN '' ELSE source END FROM market_calendar WHERE date='2026-10-23'`,
	} {
		if read(q) == "" {
			t.Fatal(q)
		}
	}

	if _, err := s.DB.Exec(ctx, `INSERT INTO news_items(feed,external_id,title,url,published_at) VALUES('tw','1','薔琵颱風來襲 台北股市23日休市1天','https://a.example','2026-10-22T20:20:00+08:00'),('tw','2','受薔琵颱風影響 台股明休市','https://b.example','2026-10-22T20:25:00+08:00')`); err != nil {
		t.Fatal(err)
	}
	at("2026-10-22 20:30")
	polled(t, k)
	text := load(t, s, "2026-10-01", "2026-10-31").Summary("2026-10-22")
	if text.Next.Text != "10/23（五）～10/26（一）薔琵颱風、光復節休市，10/27（二）開盤" || !text.Next.Disaster {
		t.Fatalf("%+v", text.Next)
	}
	if text := load(t, s, "2026-10-01", "2026-12-31").Summary("2026-10-23"); text.Now == nil || !strings.HasPrefix(text.Text, "今天休市：10/23（五）～") || text.Next == nil || text.Next.From != "2026-12-25" {
		t.Fatalf("%+v", text)
	}
	if got := read(`SELECT description FROM market_holidays WHERE date='2026-10-23'`); got != "薔琵颱風休市" {
		t.Fatal(got)
	}

	// The next day: 臺北市's page changes, the exchange's word stands, and so
	// it does after the schedule is read again.
	work("115年 10月 23日", "今天照常上班、照常上課。", "明天照常上班、照常上課。")
	p.answers["newsList"] = `{"stat":"ok","data":[]}`
	at("2026-10-23 18:00")
	polled(t, k)
	if d, _ := load(t, s, "2026-10-01", "2026-10-31").Day("2026-10-23"); *d.Open || d.Name != "薔琵颱風" {
		t.Fatalf("%+v", d)
	}
}

// 臺北市 takes its word back, or the exchange opens all the same.
func TestAnExpectedClosureThatDoesNotCome(t *testing.T) {
	s, p, k, at := filled(t)
	page := func(day, tomorrow string) {
		p.answers["nds.html"] = `<div class="Header_YMD">` + day + ` 天然災害</div><TR><TD headers='city_Name'><FONT >臺北市</FONT></TD><TD headers='x'><FONT >` + tomorrow + `</FONT></TD></TR>`
	}
	expected := func(date string) bool {
		d, _ := load(t, s, "2027-07-01", "2027-07-31").Day(date)
		return d.Expected
	}
	page("116年 7月 14日", "明天停止上班、停止上課。")
	at("2027-07-14 20:00")
	polled(t, k)
	if !expected("2027-07-15") {
		t.Fatal("not expected")
	}
	page("116年 7月 14日", "明天照常上班、照常上課。")
	at("2027-07-14 20:20")
	polled(t, k)
	if expected("2027-07-15") {
		t.Fatal("still expected")
	}
	page("116年 7月 14日", "明天停止上班、停止上課。")
	at("2027-07-14 21:00")
	polled(t, k)
	// Past midnight the page is the day before's for a while.
	at("2027-07-15 00:05")
	for name, err := range k.Poll(context.Background()) {
		if err != nil {
			t.Fatal(name, err)
		}
	}
	if !expected("2027-07-15") {
		t.Fatal("forgot it at midnight")
	}
	page("116年 7月 16日", "明天照常上班、照常上課。")
	at("2027-07-16 06:00")
	polled(t, k)
	if expected("2027-07-15") {
		t.Fatal("a day the exchange opened stays marked")
	}
	// A weekend is closed anyway.
	page("116年 7月 16日", "明天停止上班、停止上課。")
	at("2027-07-16 20:00")
	polled(t, k)
	if expected("2027-07-17") {
		t.Fatal("a Saturday")
	}
}

func TestASourceThatFailsKeepsWhatItGave(t *testing.T) {
	s, p, k, at := filled(t)
	at("2026-12-31 18:00")
	polled(t, k)
	p.answers = map[string]string{}
	at("2027-01-02 18:00")
	failed := 0
	for _, err := range k.Poll(context.Background()) {
		if err != nil {
			failed++
		}
	}
	if d, _ := load(t, s, "2027-01-01", "2027-01-31").Day("2027-01-01"); failed != 6 || *d.Open || d.Kind != KindHoliday {
		t.Fatal(failed, d)
	}
}

func TestSummaries(t *testing.T) {
	s, _, k, at := filled(t)
	at("2026-12-31 18:00")
	polled(t, k)
	for _, c := range [][3]string{
		{"2026-12-31", "今天正常交易", "1/1（五）元旦休市，1/4（一）開盤"},
		{"2027-01-01", "今天休市：1/1（五）元旦休市，1/4（一）開盤", "2/2（二）～2/10（三）春節休市，2/11（四）開盤"},
		{"2027-01-02", "今天休市：1/1（五）元旦休市，1/4（一）開盤", "2/2（二）～2/10（三）春節休市，2/11（四）開盤"},
		{"2027-01-09", "今天是週末，不開盤，1/11（一）開盤", "2/2（二）～2/10（三）春節休市，2/11（四）開盤"},
		// The weekend before a holiday's Monday.
		{"2027-02-27", "今天是週末，不開盤，3/2（二）開盤", "3/1（一）和平紀念日休市，3/2（二）開盤"},
		{"2027-04-01", "今天正常交易", "4/5（一）～4/6（二）清明連假休市，4/7（三）開盤"},
		// The year after is not published: when trading resumes is not known.
		{"2027-12-30", "今天正常交易", "12/31（五）元旦休市"},
	} {
		from, _ := time.Parse(time.DateOnly, c[0])
		calendar, err := Load(context.Background(), s, from, from.AddDate(0, 0, 60))
		if err != nil {
			t.Fatal(err)
		}
		got := calendar.Summary(c[0])
		if got.Text != c[1] || got.Next == nil || got.Next.Text != c[2] {
			t.Errorf("%s: %q, next %+v", c[0], got.Text, got.Next)
		}
	}
}

// The days things are put off to, against what happened.
func TestEvents(t *testing.T) {
	ctx := context.Background()
	s, _, k, at := filled(t)
	at("2026-12-31 18:00")
	polled(t, k)
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, q, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO market_contracts(product,month,expires_on) VALUES('TX','202611','2026-11-18')`)
	exec(`INSERT INTO users(username,password_hash,role,status) VALUES('calendar','x','member','active')`)
	var user int64
	if err := s.DB.QueryRow(ctx, `SELECT id FROM users WHERE username='calendar'`).Scan(&user); err != nil {
		t.Fatal(err)
	}
	for _, x := range [][2]string{{"2891", "中信金"}, {"3034", "聯詠"}, {"00939", "統一台灣高息動能"}, {"2330", "台積電"}, {"6028", "示範公司"}} {
		exec(`INSERT INTO instruments(symbol,name,market,kind) VALUES($1,$2,'twse','stock') ON CONFLICT DO NOTHING`, x[0], x[1])
		if x[0] != "2330" {
			exec(`INSERT INTO watchlists(user_id,symbol) VALUES($1,$2)`, user, x[0])
		}
	}
	record := func(dataset, symbol, date, key, payload string) {
		exec(`INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES($1,$2,$3,$4,$5,1)`, dataset, symbol, date, key, payload)
	}
	record("TaiwanStockDividend", "2891", "2026-07-20", "a", `{"year":"114年","CashExDividendTradingDate":"2026-07-10","StockExDividendTradingDate":"","AnnouncementDate":"2026-06-20","CashEarningsDistribution":2.5,"CashStatutorySurplus":0}`)
	record("TaiwanStockDividend", "2330", "2026-07-20", "a", `{"year":"114年","CashExDividendTradingDate":"2026-07-10","AnnouncementDate":"2026-06-20","CashEarningsDistribution":5}`)
	// Put off by its company: the later word stands.
	record("TaiwanStockDividend", "6028", "2026-04-10", "a", `{"year":"114年","CashExDividendTradingDate":"2026-04-01","AnnouncementDate":"2026-03-06","CashEarningsDistribution":1}`)
	record("TaiwanStockDividend", "6028", "2026-04-20", "b", `{"year":"114年","CashExDividendTradingDate":"2026-04-09","AnnouncementDate":"2026-03-26","CashEarningsDistribution":1}`)
	record("MOPSInvestorConference", "3034", "2027-01-05", "a", `{"name":"聯詠","time":"14:00","place":"線上法說會"}`)

	find := func(from, to string) []string {
		t.Helper()
		c := load(t, s, from, to)
		if err := c.AddMarket(ctx, s); err != nil {
			t.Fatal(err)
		}
		if err := c.AddWatched(ctx, s, user); err != nil {
			t.Fatal(err)
		}
		out := []string{}
		for _, d := range c.Days(from, to) {
			for _, e := range d.Events {
				line := d.Date[5:] + " " + strings.TrimSpace(e.Symbol+" "+e.Title)
				if e.Kind == EventDividend || e.Kind == EventConference {
					line += " " + e.Note
				}
				if e.MovedFrom != "" {
					line += " ←" + e.MovedFrom[5:]
				}
				out = append(out, line)
			}
		}
		return out
	}
	for _, c := range []struct {
		from, to string
		want     []string
	}{
		// 6/10 was 端午節: the exchange said revenue was due on the 11th.
		{"2024-06-01", "2024-06-30", []string{"06-11 5 月營收公布截止 ←06-10", "06-19 期貨結算日"}},
		{"2024-02-01", "2024-02-29", []string{"02-15 1 月營收公布截止 ←02-10", "02-21 期貨結算日"}},
		{"2025-11-01", "2025-12-05", []string{"11-10 10 月營收公布截止", "11-14 第三季財報截止", "11-19 期貨結算日", "12-01 第三季財報截止（金融業） ←11-29"}},
		{"2026-03-01", "2026-04-15", []string{"03-10 2 月營收公布截止", "03-16 2025 年報截止（大型公司與金融業） ←03-15", "03-18 期貨結算日", "03-31 2025 年報截止", "04-09 6028 除息 現金股利 1 元", "04-10 3 月營收公布截止", "04-15 期貨結算日"}},
		// 7/10 was the typhoon's; revenue was due all the same.
		{"2026-07-01", "2026-07-31", []string{"07-10 6 月營收公布截止", "07-13 2891 除息 現金股利 2.5 元 ←07-10", "07-15 期貨結算日"}},
		{"2026-11-01", "2026-11-30", []string{"11-10 10 月營收公布截止", "11-16 第三季財報截止 ←11-14", "11-18 期貨結算日", "11-30 第三季財報截止（金融業） ←11-29"}},
		// The fund is on the exchange's list alone.
		{"2027-01-01", "2027-01-31", []string{"01-04 00939 除息 現金股利 0.15 元", "01-05 3034 法說會 14:00 線上法說會", "01-11 12 月營收公布截止 ←01-10", "01-20 期貨結算日"}},
		// Both on the first day after 春節.
		{"2021-02-01", "2021-02-28", []string{"02-17 期貨結算日", "02-17 1 月營收公布截止 ←02-10"}},
	} {
		if got := find(c.from, c.to); !slices.Equal(got, c.want) {
			t.Errorf("%s:\n got %q\nwant %q", c.from, got, c.want)
		}
	}
	updated, err := Updated(ctx, s)
	if err != nil || updated["news"] == nil || updated["work"] == nil || updated["dividends"] == nil {
		t.Fatal(updated, err)
	}
}
