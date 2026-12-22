package news

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The articles are made up in the source's form: one survey each, stated in
// the title, the first sentence and the table.
func epsArticle(symbol, year, before, after string, table string) (string, string) {
	return fmt.Sprintf("鉅亨速報 - Factset 最新調查：示範公司(%s-TW)EPS預估上修至%s元，預估目標價為150元", symbol, after),
		fmt.Sprintf(`&lt;p&gt;根據FactSet最新調查，共12位分析師，對示範公司(%s-TW)做出%s年EPS預估：中位數由%s元上修至%s元，其中最高估值12.5元，最低估值9元，預估目標價為150元。&lt;/p&gt;%s`, symbol, year, before, after, table)
}

const epsTable = `&lt;table&gt;&lt;tr&gt;&lt;th&gt;預估值&lt;/th&gt;&lt;th&gt;2026年&lt;/th&gt;&lt;th&gt;2027年&lt;/th&gt;&lt;th&gt;2028年&lt;/th&gt;&lt;/tr&gt;
&lt;tr&gt;&lt;td&gt;最高值&lt;/td&gt;&lt;td&gt;12.5(12)&lt;/td&gt;&lt;td&gt;15&lt;/td&gt;&lt;td&gt;-&lt;/td&gt;&lt;/tr&gt;
&lt;tr&gt;&lt;td&gt;最低值&lt;/td&gt;&lt;td&gt;9(8.5)&lt;/td&gt;&lt;td&gt;10&lt;/td&gt;&lt;td&gt;-&lt;/td&gt;&lt;/tr&gt;
&lt;tr&gt;&lt;td&gt;平均值&lt;/td&gt;&lt;td&gt;10.8(10.1)&lt;/td&gt;&lt;td&gt;12.4&lt;/td&gt;&lt;td&gt;-&lt;/td&gt;&lt;/tr&gt;
&lt;tr&gt;&lt;td&gt;中位數&lt;/td&gt;&lt;td&gt;11(10)&lt;/td&gt;&lt;td&gt;12&lt;/td&gt;&lt;td&gt;-&lt;/td&gt;&lt;/tr&gt;&lt;/table&gt;
&lt;table&gt;&lt;tr&gt;&lt;td&gt;預估值(千元)&lt;/td&gt;&lt;td&gt;2026年&lt;/td&gt;&lt;td&gt;2027年&lt;/td&gt;&lt;/tr&gt;
&lt;tr&gt;&lt;td&gt;中位數&lt;/td&gt;&lt;td&gt;1,234,567&lt;/td&gt;&lt;td&gt;2,000,000&lt;/td&gt;&lt;/tr&gt;&lt;/table&gt;`

func targetArticle(symbol, before, after string) (string, string) {
	return fmt.Sprintf("鉅亨速報 - Factset 最新調查：示範公司(%s-TW)目標價調升至%s元", symbol, after),
		fmt.Sprintf(`&lt;p&gt;根據FactSet最新調查，共8位分析師，對示範公司(%s-TW)提出目標價估值：中位數由%s元上修至%s元，調升幅度5%%。其中最高估值1,200元，最低估值80元。&lt;/p&gt;&lt;p&gt;積極樂觀6位、保持中立2位、保守悲觀0位&lt;/p&gt;`, symbol, before, after)
}

func TestParseConsensus(t *testing.T) {
	at := time.Unix(1790000000, 0)
	title, content := epsArticle("9999", "2026", "10", "11", epsTable)
	c, err := ParseConsensus(7, title, content, at)
	if err != nil {
		t.Fatal(err)
	}
	if c.Symbol != "9999" || c.Kind != "eps" || c.Analysts != 12 || *c.Target != 150 || len(c.EPS) != 3 || len(c.Revenue) != 2 {
		t.Fatalf("%+v", c)
	}
	first := c.EPS[0]
	if first.Year != 2026 || *first.High != 12.5 || *first.Low != 9 || *first.Mean != 10.8 || *first.Median != 11 || *first.Prior != 10 {
		t.Errorf("%+v", first)
	}
	if c.EPS[1].Prior != nil || *c.EPS[1].Median != 12 || c.EPS[2].Median != nil || *c.Revenue[0].Median != 1234567 {
		t.Errorf("%+v %+v", c.EPS, c.Revenue)
	}
	title, content = targetArticle("9999", "950", "1,000")
	if c, err = ParseConsensus(8, title, content, at); err != nil {
		t.Fatal(err)
	}
	if c.Kind != "target" || c.Analysts != 8 || *c.Target != 1000 || *c.TargetPrior != 950 || *c.TargetHigh != 1200 || *c.TargetLow != 80 || fmt.Sprint(c.Ratings) != "[6 2 0]" {
		t.Errorf("%+v", c)
	}

	// What disagrees with itself, or is worded anew, is not guessed.
	reject := func(name, title, content string) {
		t.Helper()
		if c, err := ParseConsensus(9, title, content, at); err == nil {
			t.Errorf("%s: %+v", name, c)
		}
	}
	title, content = epsArticle("9999", "2026", "10", "11", epsTable)
	reject("another stock in the text", strings.Replace(title, "9999", "8888", 1), content)
	reject("no table", title, strings.Split(content, "&lt;table")[0])
	reject("new wording", title, strings.Replace(content, "做出", "給出", 1))
	reject("another title", "示範公司營收創高", content)
	title, content = epsArticle("9999", "2026", "10", "11.5", epsTable)
	reject("the table has another median", title, content)
	title, content = targetArticle("9999", "950", "1,300") // above the highest
	reject("a target out of its range", title, content)
}

// The running month is read each time, earlier months once each from the
// newest back, and an article that cannot be read is listed with its reason.
func TestPollConsensus(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	type article struct {
		id             int64
		title, content string
		at             time.Time
	}
	day := func(text string) time.Time {
		v, err := time.ParseInLocation("2006-01-02 15:04", text, taipei)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	clock := day("2023-03-15 12:00")
	eps, epsText := epsArticle("9999", "2026", "10", "11", epsTable)
	target, targetText := targetArticle("9999", "950", "1,000")
	articles := []article{
		{1, eps, epsText, day("2023-01-31 23:59")}, {2, target, targetText, day("2023-02-01 00:00")},
		{3, target, targetText, day("2023-03-02 09:00")}, {4, "示範公司(9999-TW)EPS預估，寫法不同", "", day("2023-03-03 09:00")},
	}
	fail := false
	var asked []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if fail {
			http.Error(w, "busy", 503)
			return
		}
		q := r.URL.Query()
		start, _ := strconv.ParseInt(q.Get("startAt"), 10, 64)
		end, _ := strconv.ParseInt(q.Get("endAt"), 10, 64)
		asked = append(asked, time.Unix(start, 0).In(taipei).Format(time.DateOnly))
		data := []map[string]any{}
		for _, a := range articles {
			if a.at.Unix() >= start && a.at.Unix() <= end {
				data = append(data, map[string]any{"newsId": a.id, "title": a.title, "content": a.content, "publishAt": a.at.Unix()})
			}
		}
		// One article a page, to see that every page is read.
		page, _ := strconv.Atoi(q.Get("page"))
		one := []map[string]any{}
		if page <= len(data) {
			one = data[page-1 : page]
		}
		json.NewEncoder(w).Encode(map[string]any{"items": map[string]any{"last_page": max(1, len(data)), "data": one}})
	}))
	defer server.Close()
	old := ConsensusURL
	ConsensusURL = server.URL
	defer func() { ConsensusURL = old }()
	p := &Poller{S: s, Client: server.Client(), Now: func() time.Time { return clock }, Pause: time.Millisecond}

	state := func() string {
		rows, err := s.JSON(ctx, `SELECT to_jsonb(t) FROM (SELECT to_char(month,'MM') m,articles n,complete c,jsonb_array_length(unread) u,error<>'' e FROM consensus_months ORDER BY month) t`)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := json.Marshal(rows)
		return string(b)
	}
	if err := p.PollConsensus(ctx); err != nil {
		t.Fatal(err)
	}
	if got := state(); got != `[{"c":false,"e":false,"m":"01","n":0,"u":0},{"c":true,"e":false,"m":"02","n":1,"u":0},{"c":false,"e":false,"m":"03","n":1,"u":1}]` {
		t.Fatal(got)
	}
	// The next reading starts a day before the last article kept.
	asked = nil
	if err := p.PollConsensus(ctx); err != nil {
		t.Fatal(err)
	}
	if got := state(); got != `[{"c":true,"e":false,"m":"01","n":1,"u":0},{"c":true,"e":false,"m":"02","n":1,"u":0},{"c":false,"e":false,"m":"03","n":1,"u":1}]` || asked[0] != "2023-03-01" {
		t.Fatal(got, asked)
	}
	// The article's own month, though Taipei's midnight is the day before in UTC.
	var month string
	if err := s.DB.QueryRow(ctx, `SELECT to_char(published_at AT TIME ZONE 'Asia/Taipei','YYYY-MM') FROM consensus_estimates WHERE news_id=2`).Scan(&month); err != nil || month != "2023-02" {
		t.Fatal(month, err)
	}
	// A failure keeps what there is, says so, and waits.
	fail = true
	clock = clock.Add(10 * time.Minute)
	if err := p.PollConsensus(ctx); err == nil {
		t.Fatal("no error")
	}
	if got := state(); !strings.Contains(got, `{"c":false,"e":true,"m":"03","n":1,"u":1}`) {
		t.Fatal(got)
	}
	// Once the article can be read it leaves the list; a new month begins.
	fail = false
	articles[3].title, articles[3].content = eps, epsText
	clock = day("2023-04-01 00:10")
	if err := p.PollConsensus(ctx); err != nil {
		t.Fatal(err)
	}
	if got := state(); !strings.Contains(got, `{"c":true,"e":false,"m":"03","n":2,"u":0},{"c":false,"e":false,"m":"04","n":0,"u":0}`) {
		t.Fatal(got)
	}
}
