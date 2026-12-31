package notify

import (
	"context"
	"errors"
	"fmt"
	"log"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/store"
)

// 任務完成通知 (user, 2026-12-23): when a member's own 快速選股, 策略回測 or
// Pine 腳本通知 has finished, the member is told how it went.

// TaskKinds are what a member can be told about, in the page's order: the
// member's own tasks, and each evening's 處置股推論 (disposition.go).
var TaskKinds = []string{"screening", "backtest", "pine_notify", KindDisposition, KindReminder, KindClosure, KindIndustryFlow}

// KindReminder is 個股提醒 (reminders.go): a held stock to look at.
const KindReminder = "reminder"

// KindDisposition is the evening's 處置股推論.
const KindDisposition = "disposition"

// TaskWaits are the choices of how long a task must have taken, in seconds.
var TaskWaits = []int{0, 30, 60, 300}

const (
	// taskTTL: the result is still there in the morning.
	taskTTL = 12 * 3600
	// taskWindow: a task that ended longer ago, while the service was down, is
	// left alone.
	taskWindow = "6 hours"
	namesShown = 3
)

// TaskChoice is what a member wants of one kind of task (user, 2026-12-23:
// 開始 and 結束 of each, on a page of their own).
type TaskChoice struct {
	Start    bool     `json:"start"`
	End      bool     `json:"end"`
	Channels []string `json:"channels"`
	// MinSeconds: a task that took less is not told about when it ends.
	MinSeconds int `json:"min_seconds"`
	// WatchOnly, of 處置股推論: the member's watchlist stocks alone.
	WatchOnly bool `json:"watch_only"`
	// FlowMeasure and FlowDays, of 產業連續流入: what is bought, and for how
	// many days in a row.
	FlowMeasure string `json:"flow_measure"`
	FlowDays    int    `json:"flow_days"`
}

// Normalize checks a choice as a member sent it and puts it in order.
func (t TaskChoice) Normalize() (TaskChoice, error) {
	channels, err := NormalizeKinds(t.Channels)
	if err != nil {
		return t, err
	}
	if !slices.Contains(TaskWaits, t.MinSeconds) {
		return t, fmt.Errorf("請選擇執行多久以上才通知")
	}
	// A page from before these were there sends neither.
	if t.FlowMeasure == "" {
		t.FlowMeasure = DefaultFlowMeasure
	}
	if t.FlowDays == 0 {
		t.FlowDays = DefaultFlowDays
	}
	if flowSources[t.FlowMeasure] == "" {
		return t, fmt.Errorf("請選擇法人、主力、外資、投信或成交占比")
	}
	if t.FlowDays < MinFlowDays || t.FlowDays > MaxFlowDays {
		return t, fmt.Errorf("連續天數要在 %d 到 %d 天之間", MinFlowDays, MaxFlowDays)
	}
	t.Channels = channels
	return t, nil
}

// ReachableKinds are where a member has something enabled, in the page's
// order; the browsers when there is nothing yet.
func ReachableKinds(ctx context.Context, s *store.Store, userID int64) ([]string, error) {
	rows, err := s.DB.Query(ctx, `SELECT 'browser' WHERE EXISTS(SELECT 1 FROM notify_subscriptions WHERE user_id=$1 AND disabled_at IS NULL AND stopped_at IS NULL)
 UNION SELECT kind FROM notify_channels WHERE user_id=$1 AND disabled_at IS NULL AND stopped_at IS NULL`, userID)
	if err != nil {
		return nil, err
	}
	kinds, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	if len(kinds) == 0 {
		return []string{KindBrowser}, nil
	}
	return NormalizeKinds(kinds)
}

// LoadTaskChoices reads a member's choice of every kind of task. One never
// made is: told when it ends, wherever the member can be reached. (It was the
// browsers alone at first, and a member with only a Telegram chat was told
// nowhere, 2026-12-23.)
func LoadTaskChoices(ctx context.Context, s *store.Store, userID int64) (map[string]TaskChoice, error) {
	rows, err := s.DB.Query(ctx, `SELECT kind,on_start,on_end,channels,min_seconds,watch_only,flow_measure,flow_days FROM notify_task_choices WHERE user_id=$1`, userID)
	if err != nil {
		return nil, err
	}
	out := map[string]TaskChoice{}
	var kind string
	var c TaskChoice
	if _, err = pgx.ForEachRow(rows, []any{&kind, &c.Start, &c.End, &c.Channels, &c.MinSeconds, &c.WatchOnly, &c.FlowMeasure, &c.FlowDays}, func() error {
		out[kind] = c
		c.Channels = nil
		return nil
	}); err != nil {
		return nil, err
	}
	if len(out) == len(TaskKinds) {
		return out, nil
	}
	channels, err := ReachableKinds(ctx, s, userID)
	if err != nil {
		return nil, err
	}
	for _, kind := range TaskKinds {
		if _, ok := out[kind]; !ok {
			// The member's own tasks are told about; 處置股推論 and 產業連續流入
			// are asked for.
			out[kind] = TaskChoice{End: kind != KindDisposition && kind != KindIndustryFlow, Channels: channels, MinSeconds: 30, FlowMeasure: DefaultFlowMeasure, FlowDays: DefaultFlowDays}
		}
	}
	return out, nil
}

// SaveTaskChoice keeps a member's choice of one kind, normalized.
func SaveTaskChoice(ctx context.Context, s *store.Store, userID int64, kind string, t TaskChoice) error {
	_, err := s.DB.Exec(ctx, `INSERT INTO notify_task_choices(user_id,kind,on_start,on_end,channels,min_seconds,watch_only,flow_measure,flow_days) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
		ON CONFLICT (user_id,kind) DO UPDATE SET on_start=excluded.on_start,on_end=excluded.on_end,channels=excluded.channels,min_seconds=excluded.min_seconds,watch_only=excluded.watch_only,flow_measure=excluded.flow_measure,flow_days=excluded.flow_days,updated_at=now()`,
		userID, kind, t.Start, t.End, t.Channels, t.MinSeconds, t.WatchOnly, t.FlowMeasure, t.FlowDays)
	return err
}

// TaskRef is where a task's result is on the site.
type TaskRef struct {
	Kind string `json:"kind"`
	Run  int64  `json:"run"`
	// Rule is the Pine 腳本通知 the run is of.
	Rule int64 `json:"rule,omitempty"`
	// Failed: it ended without a result.
	Failed bool `json:"failed,omitempty"`
	// Stage: StageStarted when the task begins; StageSkipped when a day went
	// by without a 選股範本 that runs by itself (自動選股通知), and Run is 0.
	Stage string `json:"stage,omitempty"`
	// Screener is that 選股範本.
	Screener int64 `json:"screener,omitempty"`
	// Date is the day a closure begins, or the one 產業連續流入 is of.
	Date string `json:"date,omitempty"`
}

const (
	StageStarted = "started"
	StageSkipped = "skipped"
)

// ended is one task that finished.
type ended struct {
	kind    string
	id      int64 // of the job, or the Pine run
	run     int64
	rule    int64
	user    int64
	name    string
	failed  bool
	partial bool // finished with some data missing
	seconds float64
	// channels are a self-started screening's own; nil for a member's task.
	channels []string
}

const endedSQL = `SELECT j.kind,j.id,COALESCE(r.id,b.id),0::bigint,COALESCE(r.user_id,b.user_id),
  COALESCE(CASE WHEN j.kind='screening' THEN NULLIF(r.name,'') ELSE s.name||' 第 '||v.version||' 版' END,''),
  j.state='needs_input',j.state='completed_with_errors',extract(epoch FROM j.updated_at-j.created_at)::float8,r.auto_channels
 FROM jobs j LEFT JOIN screening_runs r ON j.kind='screening' AND r.job_id=j.id
 LEFT JOIN backtests b ON j.kind='backtest' AND b.job_id=j.id LEFT JOIN strategy_versions v ON v.id=b.version_id LEFT JOIN strategies s ON s.id=v.strategy_id
 WHERE j.kind IN ('screening','backtest') AND j.state IN ('completed','completed_with_errors','needs_input') AND j.updated_at>now()-$1::interval
  AND COALESCE(r.id,b.id) IS NOT NULL
  AND NOT EXISTS(SELECT 1 FROM backtest_batch_items i WHERE i.run_id=b.id)
  AND NOT EXISTS(SELECT 1 FROM notify_tasks t WHERE t.kind=j.kind AND t.task_id=j.id AND t.outcome=CASE WHEN j.state='needs_input' THEN 'failed' ELSE 'done' END)
UNION ALL SELECT 'pine_notify',p.id,p.id,p.rule_id,p.user_id,p.name||CASE WHEN p.sample>0 THEN '（試算）' ELSE '' END,p.state='failed',false,extract(epoch FROM p.completed_at-p.created_at)::float8,NULL::jsonb
 FROM pine_notify_runs p WHERE p.state IN ('completed','failed') AND p.completed_at>now()-$1::interval
  AND NOT EXISTS(SELECT 1 FROM notify_tasks t WHERE t.kind='pine_notify' AND t.task_id=p.id AND t.outcome=CASE WHEN p.state='failed' THEN 'failed' ELSE 'done' END)
UNION ALL SELECT 'backtest_batch',b.id,b.id,b.strategy_id,b.user_id,s.name,false,EXISTS(SELECT 1 FROM backtest_batch_items i LEFT JOIN backtests r ON r.id=i.run_id LEFT JOIN jobs j ON j.id=r.job_id
   WHERE i.batch_id=b.id AND j.state IS DISTINCT FROM 'completed'),extract(epoch FROM b.completed_at-b.created_at)::float8,NULL::jsonb
 FROM backtest_batches b JOIN strategies s ON s.id=b.strategy_id WHERE b.completed_at>now()-$1::interval AND b.cancelled_at IS NULL
  AND NOT EXISTS(SELECT 1 FROM notify_tasks t WHERE t.kind='backtest_batch' AND t.task_id=b.id AND t.outcome='done')
ORDER BY 2 LIMIT 50`

const startedSQL = `SELECT j.kind,j.id,COALESCE(r.id,b.id),0::bigint,COALESCE(r.user_id,b.user_id),
  COALESCE(CASE WHEN j.kind='screening' THEN NULLIF(r.name,'') ELSE s.name||' 第 '||v.version||' 版' END,'')
 FROM jobs j LEFT JOIN screening_runs r ON j.kind='screening' AND r.job_id=j.id
 LEFT JOIN backtests b ON j.kind='backtest' AND b.job_id=j.id LEFT JOIN strategy_versions v ON v.id=b.version_id LEFT JOIN strategies s ON s.id=v.strategy_id
 WHERE j.kind IN ('screening','backtest') AND j.state='running' AND COALESCE(r.id,b.id) IS NOT NULL
  AND NOT EXISTS(SELECT 1 FROM backtest_batch_items i WHERE i.run_id=b.id AND i.place>1)
  AND NOT EXISTS(SELECT 1 FROM notify_tasks t WHERE t.kind=j.kind AND t.task_id=j.id AND t.outcome='started')
UNION ALL SELECT 'pine_notify',p.id,p.id,p.rule_id,p.user_id,p.name||CASE WHEN p.sample>0 THEN '（試算）' ELSE '' END
 FROM pine_notify_runs p WHERE p.state='running'
  AND NOT EXISTS(SELECT 1 FROM notify_tasks t WHERE t.kind='pine_notify' AND t.task_id=p.id AND t.outcome='started')
ORDER BY 2 LIMIT 50`

// seen marks an outcome of a task; false when it was marked before. A member
// is told once, even if the push then fails.
func seen(ctx context.Context, s *store.Store, t ended, outcome string) (bool, error) {
	tag, err := s.DB.Exec(ctx, `INSERT INTO notify_tasks(kind,task_id,outcome) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, t.kind, t.id, outcome)
	return err == nil && tag.RowsAffected() > 0, err
}

// tell delivers what was seen of a task.
func tell(ctx context.Context, s *store.Store, t ended, outcome string, d Delivery, deliver func(context.Context, Delivery) (Delivery, error)) error {
	d.UserID, d.Date = t.user, time.Now().In(time.FixedZone("Asia/Taipei", 8*3600)).Format(time.DateOnly)
	d, err := deliver(ctx, d)
	if err != nil {
		return err
	}
	_, err = s.DB.Exec(ctx, `UPDATE notify_tasks SET delivery_id=$4 WHERE kind=$1 AND task_id=$2 AND outcome=$3`, t.kind, t.id, outcome, d.ID)
	return err
}

// Started tells members about their tasks that began since the last look.
// One that began and ended between two looks is only told about as ended.
func Started(ctx context.Context, s *store.Store, deliver func(context.Context, Delivery) (Delivery, error)) error {
	rows, err := s.DB.Query(ctx, startedSQL)
	if err != nil {
		return err
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (ended, error) {
		var t ended
		return t, row.Scan(&t.kind, &t.id, &t.run, &t.rule, &t.user, &t.name)
	})
	if err != nil {
		return err
	}
	for _, t := range list {
		if fresh, err := seen(ctx, s, t, "started"); err != nil {
			return err
		} else if !fresh {
			continue
		}
		choices, err := LoadTaskChoices(ctx, s, t.user)
		if err != nil {
			return err
		}
		choice := choices[t.kind]
		if !choice.Start {
			continue
		}
		body, err := startText(ctx, s, t)
		if err != nil {
			log.Printf("notify: %s %d: %v", t.kind, t.id, err)
			continue
		}
		if err = tell(ctx, s, t, "started", Delivery{Title: cut(taskNames[t.kind]+"開始："+taskName(t), 80), Body: cut(body, 300), Kinds: choice.Channels,
			Task: &TaskRef{Kind: t.kind, Run: t.run, Rule: t.rule, Stage: StageStarted}}, deliver); err != nil {
			return err
		}
	}
	return nil
}

// Tasks tells members about their tasks that finished since the last look.
func Tasks(ctx context.Context, s *store.Store, deliver func(context.Context, Delivery) (Delivery, error)) error {
	rows, err := s.DB.Query(ctx, endedSQL, taskWindow)
	if err != nil {
		return err
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (ended, error) {
		var t ended
		return t, row.Scan(&t.kind, &t.id, &t.run, &t.rule, &t.user, &t.name, &t.failed, &t.partial, &t.seconds, &t.channels)
	})
	if err != nil {
		return err
	}
	for _, t := range list {
		outcome := "done"
		if t.failed {
			outcome = "failed"
		}
		if fresh, err := seen(ctx, s, t, outcome); err != nil {
			return err
		} else if !fresh {
			continue
		}
		channels := t.channels
		// A template that runs by itself says where, and how long it took does
		// not matter: the member is not waiting in front of it.
		if channels == nil {
			choices, err := LoadTaskChoices(ctx, s, t.user)
			if err != nil {
				return err
			}
			choice := choices[choiceOf(t.kind)]
			if !choice.End || t.seconds < float64(choice.MinSeconds) {
				continue
			}
			channels = choice.Channels
		}
		title, body, err := taskText(ctx, s, t)
		if err != nil {
			log.Printf("notify: %s %d: %v", t.kind, t.id, err)
			continue
		}
		d := Delivery{Title: title, Body: body, Kinds: channels, Task: &TaskRef{Kind: t.kind, Run: t.run, Rule: t.rule, Failed: t.failed}}
		if !t.failed {
			switch t.kind {
			case "screening":
				d.File = func(ctx context.Context) (*Attachment, error) { return ScreeningFile(ctx, s, t.run) }
			case "pine_notify":
				d.File = func(ctx context.Context) (*Attachment, error) { return PineFile(ctx, s, t.run) }
			}
		}
		if err = tell(ctx, s, t, outcome, d, deliver); err != nil {
			return err
		}
	}
	return nil
}

// Took is a duration as a reader says it: 38 秒, 3 分 20 秒, 6 小時 27 分.
func Took(seconds float64) string {
	n := int(seconds + 0.5)
	switch {
	case n < 60:
		return strconv.Itoa(max(n, 1)) + " 秒"
	case n < 3600:
		if n%60 == 0 {
			return strconv.Itoa(n/60) + " 分"
		}
		return fmt.Sprintf("%d 分 %d 秒", n/60, n%60)
	}
	n = (n + 30) / 60
	if n%60 == 0 {
		return strconv.Itoa(n/60) + " 小時"
	}
	return fmt.Sprintf("%d 小時 %d 分", n/60, n%60)
}

func percent(v float64, sign bool) string {
	format := "%.2f%%"
	if sign {
		format = "%+.2f%%"
	}
	return fmt.Sprintf(format, v*100)
}

// KindBacktestBatch is a comparison of a strategy's combinations of rules
// (規則組合): told about once, when its last backtest has ended.
const KindBacktestBatch = "backtest_batch"

// choiceOf is the kind whose choice a task follows.
func choiceOf(kind string) string {
	if kind == KindBacktestBatch {
		return "backtest"
	}
	return kind
}

var taskNames = map[string]string{"screening": "快速選股", "backtest": "策略回測", KindBacktestBatch: "組合回測", "pine_notify": "腳本通知"}

func taskName(t ended) string {
	if t.name == "" {
		return "未命名的條件"
	}
	return t.name
}

// startText is what a task that begins covers.
func startText(ctx context.Context, s *store.Store, t ended) (string, error) {
	var from, to string
	var days, stocks int
	switch t.kind {
	case "screening":
		if err := s.DB.QueryRow(ctx, `SELECT COALESCE(to_char(r.range_start,'MM/DD'),''),to_char(COALESCE(r.range_end,r.date),'MM/DD'),count(d.date)::int,COALESCE(max(d.total),0)::int
 FROM screening_runs r LEFT JOIN screening_run_days d ON d.run_id=r.id WHERE r.id=$1 GROUP BY r.id`, t.run).Scan(&from, &to, &days, &stocks); err != nil {
			return "", err
		}
		if from != "" && from != to {
			to = fmt.Sprintf("%s～%s（%d 個交易日）", from, to, days)
		}
	case "backtest":
		err := s.DB.QueryRow(ctx, `SELECT to_char(start_date,'YYYY/MM/DD'),to_char(end_date,'YYYY/MM/DD') FROM backtests WHERE id=$1`, t.run).Scan(&from, &to)
		return from + "～" + to + "，完成後的結果在回測紀錄。", err
	default:
		if err := s.DB.QueryRow(ctx, `SELECT to_char(trading_date,'MM/DD'),total FROM pine_notify_runs WHERE id=$1`, t.run).Scan(&to, &stocks); err != nil {
			return "", err
		}
	}
	return fmt.Sprintf("%s，共 %s 檔。", to, grouped(float64(stocks))), nil
}

// taskText is what the member reads: which task, and its result in one line.
func taskText(ctx context.Context, s *store.Store, t ended) (title, body string, err error) {
	kind, name := taskNames[t.kind], taskName(t)
	if t.channels != nil {
		kind = "選股"
	}
	took := "，用時 " + Took(t.seconds)
	if t.failed {
		return cut(kind+"沒有完成："+name, 80), "執行中斷，原因與重試請看結果頁或「我的任務」" + took + "。", nil
	}
	title = cut(kind+"完成："+name, 80)
	switch t.kind {
	case "screening":
		body, err = screeningText(ctx, s, t.run)
	case "backtest":
		body, err = backtestText(ctx, s, t.run)
		if t.partial {
			body += "，部分股票缺資料"
		}
	case KindBacktestBatch:
		body, err = batchText(ctx, s, t.run)
	default:
		body, err = pineText(ctx, s, t.run)
	}
	if err != nil {
		return "", "", err
	}
	body += took + "。"
	if choiceOf(t.kind) == "backtest" {
		body += "回測研究，不是投資建議。"
	}
	return title, cut(body, 300), nil
}

func screeningText(ctx context.Context, s *store.Store, run int64) (string, error) {
	var from, to string
	var matched, stocks, total int
	var descending bool
	if err := s.DB.QueryRow(ctx, `SELECT COALESCE(to_char(r.range_start,'MM/DD'),''),to_char(COALESCE(r.range_end,r.date),'MM/DD'),COALESCE((r.definition->>'descending')::boolean,true),
  (SELECT count(*) FROM screening_results x WHERE x.run_id=r.id AND x.status='matched'),
  (SELECT count(DISTINCT symbol) FROM screening_results x WHERE x.run_id=r.id AND x.status='matched'),
  (SELECT count(DISTINCT symbol) FROM screening_results x WHERE x.run_id=r.id)
 FROM screening_runs r WHERE r.id=$1`, run).Scan(&from, &to, &descending, &matched, &stocks, &total); err != nil {
		return "", err
	}
	body := fmt.Sprintf("%s 符合 %s 檔（共 %s 檔）", to, grouped(float64(matched)), grouped(float64(total)))
	if from != "" && from != to {
		body = fmt.Sprintf("%s～%s 符合 %s 檔次、不重複 %s 檔（共 %s 檔）", from, to, grouped(float64(matched)), grouped(float64(stocks)), grouped(float64(total)))
	}
	if stocks == 0 {
		return body, nil
	}
	order := "ASC"
	if descending {
		order = "DESC"
	}
	rows, err := s.DB.Query(ctx, `SELECT x.symbol||' '||COALESCE(i.name,'') FROM (SELECT DISTINCT ON (symbol) symbol,sort_value,date FROM screening_results WHERE run_id=$1 AND status='matched' ORDER BY symbol,date DESC) x
 LEFT JOIN instruments i ON i.symbol=x.symbol ORDER BY x.date DESC,x.sort_value `+order+` NULLS LAST,x.symbol LIMIT $2`, run, namesShown)
	if err != nil {
		return "", err
	}
	list, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return "", err
	}
	for i := range list {
		list[i] = strings.TrimSpace(list[i])
	}
	body += "：" + strings.Join(list, "、")
	if stocks > len(list) {
		body += "…"
	}
	return body, nil
}

func backtestText(ctx context.Context, s *store.Store, run int64) (string, error) {
	var from, to string
	var total, win, drawdown *float64
	var trades *int
	if err := s.DB.QueryRow(ctx, `SELECT to_char(start_date,'YYYY/MM/DD'),to_char(end_date,'YYYY/MM/DD'),(result->'performance'->>'total_return')::float8,
  (result->'performance'->>'win_rate')::float8,(result->'performance'->>'max_drawdown')::float8,(result->'performance'->>'closed_trades')::float8::int FROM backtests WHERE id=$1`, run).
		Scan(&from, &to, &total, &win, &drawdown, &trades); err != nil {
		return "", err
	}
	parts := []string{from + "～" + to}
	if total != nil {
		parts = append(parts, "總報酬 "+percent(*total, true))
	}
	if win != nil && trades != nil && *trades > 0 {
		parts = append(parts, "勝率 "+percent(*win, false))
	}
	if drawdown != nil {
		parts = append(parts, "最大回落 "+percent(*drawdown, false))
	}
	if trades != nil {
		parts = append(parts, "交易 "+grouped(float64(*trades))+" 筆")
	}
	return strings.Join(parts, "，"), nil
}

// batchText is how many combinations ended, and the one with the best win
// rate and the one with the best return.
func batchText(ctx context.Context, s *store.Store, batch int64) (string, error) {
	var from, to string
	var all, done int
	if err := s.DB.QueryRow(ctx, `SELECT to_char(b.start_date,'YYYY/MM/DD'),to_char(b.end_date,'YYYY/MM/DD'),count(*),count(*) FILTER (WHERE j.state='completed')
 FROM backtest_batches b JOIN backtest_batch_items i ON i.batch_id=b.id LEFT JOIN backtests r ON r.id=i.run_id LEFT JOIN jobs j ON j.id=r.job_id WHERE b.id=$1 GROUP BY b.id`, batch).Scan(&from, &to, &all, &done); err != nil {
		return "", err
	}
	body := fmt.Sprintf("%s～%s，完成 %d／%d 個組合", from, to, done, all)
	for _, best := range []struct{ field, label, also string }{{"win_rate", "勝率最高", " AND (r.result->'performance'->>'closed_trades')::float8>0"}, {"total_return", "總報酬最高", ""}} {
		var name string
		var value float64
		err := s.DB.QueryRow(ctx, `SELECT i.name,(r.result->'performance'->>'`+best.field+`')::float8 FROM backtest_batch_items i JOIN backtests r ON r.id=i.run_id JOIN jobs j ON j.id=r.job_id
 WHERE i.batch_id=$1 AND j.state='completed' AND r.result->'performance'->>'`+best.field+`' IS NOT NULL`+best.also+` ORDER BY 2 DESC,i.place LIMIT 1`, batch).Scan(&name, &value)
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return "", err
		}
		body += fmt.Sprintf("，%s：%s %s", best.label, name, percent(value, best.field == "total_return"))
	}
	return body, nil
}

func pineText(ctx context.Context, s *store.Store, run int64) (string, error) {
	var day string
	var hits, total, failed int
	if err := s.DB.QueryRow(ctx, `SELECT to_char(trading_date,'MM/DD'),hits,total,errors FROM pine_notify_runs WHERE id=$1`, run).Scan(&day, &hits, &total, &failed); err != nil {
		return "", err
	}
	body := fmt.Sprintf("%s 符合 %s 檔（共 %s 檔）", day, grouped(float64(hits)), grouped(float64(total)))
	if failed > 0 {
		body += fmt.Sprintf("，%s 檔計算失敗", grouped(float64(failed)))
	}
	return body, nil
}
