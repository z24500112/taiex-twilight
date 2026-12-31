package notify

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/industryflow"
	"twstock/internal/realtime"
	"twstock/internal/store"
)

// KindIndustryFlow is 產業連續流入 (user, 2027-01-01): the industries of 資金流向
// that have now been bought for as many days in a row as the member asked
// for. It is off until it is asked for.
const KindIndustryFlow = "industry_flow"

const (
	// DefaultFlowMeasure and DefaultFlowDays are what is looked at at first.
	DefaultFlowMeasure = "inst"
	DefaultFlowDays    = 3
	// MinFlowDays and MaxFlowDays are the runs that can be asked for.
	MinFlowDays, MaxFlowDays = 2, 20
	// flowHistory is how many days back a run is counted.
	flowHistory = 60
	// flowLines is how many industries a message describes.
	flowLines = 10
)

// flowSources are what has to be in for a measure's day.
var flowSources = map[string]string{"share": "flow", "inst": "flow_institution", "foreign": "flow_institution", "trust": "flow_institution", "broker": "flow_broker"}

// flowDays keeps the frames of the last days while nothing of them changed.
type flowDays struct {
	stamp  string
	names  []string
	frames []industryflow.Moment
}

func (f *flowDays) read(ctx context.Context, s *store.Store) error {
	var stamp string
	if err := s.DB.QueryRow(ctx, `SELECT count(*)||'|'||COALESCE(max(computed_at)::text,'') FROM industry_flow_marks`).Scan(&stamp); err != nil || stamp == f.stamp {
		return err
	}
	flow, err := industryflow.Read(ctx, s.DB, industryflow.UnitDay, flowHistory+25)
	if err != nil {
		return err
	}
	*f = flowDays{stamp: stamp, names: flow.Industries, frames: industryflow.Play(flow, industryflow.UnitDay, flowHistory, "")}
	return nil
}

// FlowRun is an industry on its way in: how many days, what they come to
// together and the last of them, by the measure, and the day's move (%).
type FlowRun struct {
	Industry   string
	Days       int
	Sum, Today float64
	Move       *float64
	// Watched are the member's stocks of it, asked for alone.
	Watched []string
}

// flowRuns are the industries that reach days in a row on the frame at, and
// the ones that have gone on for longer, the longest first.
func flowRuns(names []string, frames []industryflow.Moment, at int, measure string, days int) (reached, longer []FlowRun) {
	for i, name := range names {
		n := industryflow.Streak(frames, at, i, measure)
		if n < days {
			continue
		}
		run := FlowRun{Industry: name, Days: n, Move: frames[at].Points[i].Move, Today: *industryflow.Measured(frames[at].Points[i], measure)}
		for k := at - n + 1; k <= at; k++ {
			run.Sum += *industryflow.Measured(frames[k].Points[i], measure)
		}
		// One that fills the frames there are began before them.
		if n == days && n <= at {
			reached = append(reached, run)
		} else {
			longer = append(longer, run)
		}
	}
	slices.SortStableFunc(reached, func(a, b FlowRun) int { return compareDown(a.Sum, b.Sum) })
	slices.SortStableFunc(longer, func(a, b FlowRun) int {
		if a.Days != b.Days {
			return b.Days - a.Days
		}
		return compareDown(a.Sum, b.Sum)
	})
	return reached, longer
}

func compareDown(a, b float64) int {
	switch {
	case a > b:
		return -1
	case a < b:
		return 1
	}
	return 0
}

// IndustryStreaks tells the members who asked, once a day, which industries
// reached their number of days. A day with none is not told of; nor is one
// once the next day has opened.
func (w *Worker) IndustryStreaks(ctx context.Context, now time.Time, deliver func(context.Context, Delivery) (Delivery, error)) error {
	var asked bool
	if err := w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM notify_task_choices WHERE kind=$1 AND on_end)`, KindIndustryFlow).Scan(&asked); err != nil || !asked {
		return err
	}
	day, _, err := AutoDay(ctx, w.S, now)
	if err != nil || day == "" {
		return err
	}
	next, err := nextTradingDay(ctx, w.S, day)
	if err != nil {
		return err
	}
	if opens, _ := time.ParseInLocation(time.DateOnly, next, realtime.Taipei); !now.Before(opens.Add(SessionOpen * time.Minute)) {
		return nil
	}
	rows, err := w.S.DB.Query(ctx, `SELECT c.user_id,c.channels,c.watch_only,c.flow_measure,c.flow_days FROM notify_task_choices c JOIN users u ON u.id=c.user_id
 WHERE c.kind=$1 AND c.on_end AND u.status='active' AND NOT EXISTS(SELECT 1 FROM industry_flow_notices n WHERE n.user_id=c.user_id AND n.date=$2::date) ORDER BY c.user_id`, KindIndustryFlow, day)
	if err != nil {
		return err
	}
	type member struct {
		id       int64
		channels []string
		watch    bool
		measure  string
		days     int
	}
	members, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (member, error) {
		var m member
		return m, row.Scan(&m.id, &m.channels, &m.watch, &m.measure, &m.days)
	})
	if err != nil || len(members) == 0 {
		return err
	}
	if err = w.arrivals.look(ctx, w.S, day); err != nil {
		return err
	}
	ready := map[string]bool{}
	for _, m := range members {
		source := flowSources[m.measure]
		if _, looked := ready[source]; !looked {
			missing, err := w.arrivals.missing(ctx, w.S, []string{source}, now, false)
			if err != nil {
				return err
			}
			ready[source] = len(missing) == 0
		}
		if !ready[source] {
			continue
		}
		if err = w.flow.read(ctx, w.S); err != nil {
			return err
		}
		at := slices.IndexFunc(w.flow.frames, func(f industryflow.Moment) bool { return f.Date == day })
		if at < 0 {
			return nil // not added up yet
		}
		reached, longer := flowRuns(w.flow.names, w.flow.frames, at, m.measure, m.days)
		if m.watch {
			if reached, longer, err = w.watchedRuns(ctx, m.id, reached, longer); err != nil {
				return err
			}
		}
		if len(reached) == 0 {
			continue
		}
		// Claimed first: it is told once, even if the push then fails.
		var claimed bool
		err := w.S.DB.QueryRow(ctx, `INSERT INTO industry_flow_notices(user_id,date) VALUES($1,$2::date) ON CONFLICT DO NOTHING RETURNING true`, m.id, day).Scan(&claimed)
		if err == pgx.ErrNoRows {
			continue
		}
		if err != nil {
			return err
		}
		title, body := FlowText(day, m.measure, m.days, reached, longer)
		d, err := deliver(ctx, Delivery{UserID: m.id, Date: now.In(realtime.Taipei).Format(time.DateOnly), Kinds: m.channels, Title: cut(title, 80), Body: cut(body, bodyMax), Task: &TaskRef{Kind: KindIndustryFlow, Date: day}})
		if err != nil {
			return err
		}
		if _, err = w.S.DB.Exec(ctx, `UPDATE industry_flow_notices SET delivery_id=$3 WHERE user_id=$1 AND date=$2::date`, m.id, day, d.ID); err != nil {
			return err
		}
	}
	return nil
}

// watchedRuns keeps the runs of the industries a member watches a stock of.
func (w *Worker) watchedRuns(ctx context.Context, user int64, reached, longer []FlowRun) ([]FlowRun, []FlowRun, error) {
	rows, err := w.S.DB.Query(ctx, `SELECT i.symbol,i.name FROM instruments i WHERE i.kind='stock' AND i.symbol IN (SELECT symbol FROM watchlists WHERE user_id=$1 UNION SELECT symbol FROM watchlist_group_members WHERE user_id=$1) ORDER BY i.symbol`, user)
	if err != nil {
		return nil, nil, err
	}
	names := map[string]string{}
	symbols := []string{}
	var symbol, name string
	if _, err = pgx.ForEachRow(rows, []any{&symbol, &name}, func() error {
		symbols, names[symbol] = append(symbols, symbol), name
		return nil
	}); err != nil {
		return nil, nil, err
	}
	industries, err := industryflow.IndustriesOf(ctx, w.S, symbols)
	if err != nil {
		return nil, nil, err
	}
	own := map[string][]string{}
	for _, symbol := range symbols {
		own[industries[symbol]] = append(own[industries[symbol]], symbol+" "+names[symbol])
	}
	keep := func(list []FlowRun) []FlowRun {
		out := []FlowRun{}
		for _, r := range list {
			if len(own[r.Industry]) > 0 {
				r.Watched = own[r.Industry]
				out = append(out, r)
			}
		}
		return out
	}
	return keep(reached), keep(longer), nil
}

// flowWords name a measure and what a run of it is.
var flowWords = map[string][2]string{"inst": {"法人", "買超"}, "foreign": {"外資", "買超"}, "trust": {"投信", "買超"}, "broker": {"主力", "買超"}, "share": {"成交占比", "增加"}}

// FlowText is a day's runs as a message.
func FlowText(day, measure string, days int, reached, longer []FlowRun) (title, body string) {
	names := []string{}
	for _, r := range reached[:min(namesShown, len(reached))] {
		names = append(names, r.Industry)
	}
	title = "產業連續流入：" + strings.Join(names, "、")
	if len(reached) > namesShown {
		title += fmt.Sprintf("等 %d 個產業", len(reached))
	}
	words := flowWords[measure]
	head := fmt.Sprintf("%s 收盤後，%s剛達到連續 %d 天%s：", shortDay(day), words[0], days, words[1])
	if measure == "share" {
		head = fmt.Sprintf("%s 收盤後，成交占比剛達到連續 %d 天高於前 20 天平均：", shortDay(day), days)
	}
	lines := []string{head}
	for n, r := range reached {
		if n == flowLines {
			lines = append(lines, fmt.Sprintf("另有 %d 個產業，請到網站的「資金流向」查看。", len(reached)-n))
			break
		}
		line := fmt.Sprintf("%s：%d 天合計 %s 億元，最後一天 %s 億元", r.Industry, r.Days, signed(r.Sum), signed(r.Today))
		if measure == "share" {
			line = fmt.Sprintf("%s：最後一天 %s 個百分點", r.Industry, signed(r.Today))
		}
		if r.Move != nil {
			line += fmt.Sprintf("，產業漲跌 %s%%", signed(*r.Move))
		}
		if len(r.Watched) > 0 {
			line += "（自選：" + strings.Join(r.Watched[:min(namesShown, len(r.Watched))], "、")
			if len(r.Watched) > namesShown {
				line += fmt.Sprintf("等 %d 檔", len(r.Watched))
			}
			line += "）"
		}
		lines = append(lines, line)
	}
	if len(longer) > 0 {
		more := []string{}
		for _, r := range longer[:min(6, len(longer))] {
			more = append(more, fmt.Sprintf("%s %d 天", r.Industry, r.Days))
		}
		text := "已經連續更久：" + strings.Join(more, "、")
		if len(longer) > 6 {
			text += fmt.Sprintf("等 %d 個產業", len(longer))
		}
		lines = append(lines, text)
	}
	if measure != "share" {
		lines = append(lines, "金額是買賣超股數乘以當日均價的估算，僅供參考。")
	}
	return title, strings.Join(lines, "\n")
}

// signed writes a figure with its sign: +12.3, −4.05.
func signed(v float64) string {
	digits := 2
	if v >= 10 || v <= -10 {
		digits = 1
	}
	text := fmt.Sprintf("%.*f", digits, v)
	if strings.Trim(text, "-0.") == "" {
		return "0"
	}
	if v < 0 {
		return "−" + text[1:]
	}
	return "+" + text
}
