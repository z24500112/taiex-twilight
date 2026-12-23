package notify

import (
	"context"
	"encoding/json"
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

// TaskKinds are the tasks a member can be told about, in the page's order.
var TaskKinds = []string{"screening", "backtest", "pine_notify"}

// TaskWaits are the choices of how long a task must have taken, in seconds.
var TaskWaits = []int{0, 30, 60, 300}

const (
	// taskTTL: the result is still there in the morning.
	taskTTL = 12 * 3600
	// taskWindow: a task that ended longer ago, while the service was down, is
	// left alone.
	taskWindow = "6 hours"
	taskNames  = 3
)

// TaskSettings are a member's choices.
type TaskSettings struct {
	Kinds      []string `json:"kinds"`
	Channels   []string `json:"channels"`
	MinSeconds int      `json:"min_seconds"`
}

// DefaultTaskSettings hold until a member saves their own.
func DefaultTaskSettings() TaskSettings {
	return TaskSettings{Kinds: slices.Clone(TaskKinds), Channels: []string{KindBrowser}, MinSeconds: 30}
}

// Normalize checks settings as a member sent them and puts them in order.
func (t TaskSettings) Normalize() (TaskSettings, error) {
	kinds := []string{}
	for _, k := range TaskKinds {
		if slices.Contains(t.Kinds, k) {
			kinds = append(kinds, k)
		}
	}
	for _, k := range t.Kinds {
		if !slices.Contains(TaskKinds, k) {
			return t, fmt.Errorf("不支援的任務類型")
		}
	}
	channels, err := NormalizeKinds(t.Channels)
	if err != nil {
		return t, err
	}
	if !slices.Contains(TaskWaits, t.MinSeconds) {
		return t, fmt.Errorf("請選擇執行多久以上才通知")
	}
	return TaskSettings{Kinds: kinds, Channels: channels, MinSeconds: t.MinSeconds}, nil
}

// LoadTaskSettings reads a member's choices, or the defaults.
func LoadTaskSettings(ctx context.Context, s *store.Store, userID int64) (TaskSettings, error) {
	var kinds, channels []byte
	t := TaskSettings{}
	err := s.DB.QueryRow(ctx, `SELECT kinds,channels,min_seconds FROM notify_task_settings WHERE user_id=$1`, userID).Scan(&kinds, &channels, &t.MinSeconds)
	if errors.Is(err, pgx.ErrNoRows) {
		return DefaultTaskSettings(), nil
	}
	if err != nil {
		return t, err
	}
	if err = json.Unmarshal(kinds, &t.Kinds); err != nil {
		return t, err
	}
	return t, json.Unmarshal(channels, &t.Channels)
}

// SaveTaskSettings keeps a member's choices, normalized.
func SaveTaskSettings(ctx context.Context, s *store.Store, userID int64, t TaskSettings) error {
	kinds, _ := json.Marshal(t.Kinds)
	channels, _ := json.Marshal(t.Channels)
	_, err := s.DB.Exec(ctx, `INSERT INTO notify_task_settings(user_id,kinds,channels,min_seconds) VALUES($1,$2,$3,$4)
		ON CONFLICT (user_id) DO UPDATE SET kinds=excluded.kinds,channels=excluded.channels,min_seconds=excluded.min_seconds,updated_at=now()`, userID, kinds, channels, t.MinSeconds)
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
}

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
}

const endedSQL = `SELECT j.kind,j.id,COALESCE(r.id,b.id),0::bigint,COALESCE(r.user_id,b.user_id),
  COALESCE(CASE WHEN j.kind='screening' THEN NULLIF(r.name,'') ELSE s.name||' 第 '||v.version||' 版' END,''),
  j.state='needs_input',j.state='completed_with_errors',extract(epoch FROM j.updated_at-j.created_at)::float8
 FROM jobs j LEFT JOIN screening_runs r ON j.kind='screening' AND r.job_id=j.id
 LEFT JOIN backtests b ON j.kind='backtest' AND b.job_id=j.id LEFT JOIN strategy_versions v ON v.id=b.version_id LEFT JOIN strategies s ON s.id=v.strategy_id
 WHERE j.kind IN ('screening','backtest') AND j.state IN ('completed','completed_with_errors','needs_input') AND j.updated_at>now()-$1::interval
  AND COALESCE(r.id,b.id) IS NOT NULL
  AND NOT EXISTS(SELECT 1 FROM notify_tasks t WHERE t.kind=j.kind AND t.task_id=j.id AND t.outcome=CASE WHEN j.state='needs_input' THEN 'failed' ELSE 'done' END)
UNION ALL SELECT 'pine_notify',p.id,p.id,p.rule_id,p.user_id,p.name||CASE WHEN p.sample>0 THEN '（試算）' ELSE '' END,p.state='failed',false,extract(epoch FROM p.completed_at-p.created_at)::float8
 FROM pine_notify_runs p WHERE p.state IN ('completed','failed') AND p.completed_at>now()-$1::interval
  AND NOT EXISTS(SELECT 1 FROM notify_tasks t WHERE t.kind='pine_notify' AND t.task_id=p.id AND t.outcome=CASE WHEN p.state='failed' THEN 'failed' ELSE 'done' END)
ORDER BY 2 LIMIT 50`

// Tasks tells members about their tasks that finished since the last look.
func Tasks(ctx context.Context, s *store.Store, deliver func(context.Context, Delivery) (Delivery, error)) error {
	rows, err := s.DB.Query(ctx, endedSQL, taskWindow)
	if err != nil {
		return err
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (ended, error) {
		var t ended
		return t, row.Scan(&t.kind, &t.id, &t.run, &t.rule, &t.user, &t.name, &t.failed, &t.partial, &t.seconds)
	})
	if err != nil {
		return err
	}
	for _, t := range list {
		outcome := "done"
		if t.failed {
			outcome = "failed"
		}
		// Told about once, even if the push then fails.
		tag, err := s.DB.Exec(ctx, `INSERT INTO notify_tasks(kind,task_id,outcome) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, t.kind, t.id, outcome)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			continue
		}
		settings, err := LoadTaskSettings(ctx, s, t.user)
		if err != nil {
			return err
		}
		if !slices.Contains(settings.Kinds, t.kind) || t.seconds < float64(settings.MinSeconds) {
			continue
		}
		title, body, err := taskText(ctx, s, t)
		if err != nil {
			log.Printf("notify: %s %d: %v", t.kind, t.id, err)
			continue
		}
		now := time.Now().In(time.FixedZone("Asia/Taipei", 8*3600))
		d, err := deliver(ctx, Delivery{UserID: t.user, Date: now.Format(time.DateOnly), Title: title, Body: body, Kinds: settings.Channels,
			Task: &TaskRef{Kind: t.kind, Run: t.run, Rule: t.rule, Failed: t.failed}})
		if err != nil {
			return err
		}
		if _, err = s.DB.Exec(ctx, `UPDATE notify_tasks SET delivery_id=$4 WHERE kind=$1 AND task_id=$2 AND outcome=$3`, t.kind, t.id, outcome, d.ID); err != nil {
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

// taskText is what the member reads: which task, and its result in one line.
func taskText(ctx context.Context, s *store.Store, t ended) (title, body string, err error) {
	names := map[string]string{"screening": "快速選股", "backtest": "策略回測", "pine_notify": "腳本通知"}
	name := t.name
	if name == "" {
		name = "未命名的條件"
	}
	took := "，用時 " + Took(t.seconds)
	if t.failed {
		return cut(names[t.kind]+"沒有完成："+name, 80), "執行中斷，原因與重試請看結果頁或「我的任務」" + took + "。", nil
	}
	title = cut(names[t.kind]+"完成："+name, 80)
	switch t.kind {
	case "screening":
		body, err = screeningText(ctx, s, t.run)
	case "backtest":
		body, err = backtestText(ctx, s, t.run)
		if t.partial {
			body += "，部分股票缺資料"
		}
	default:
		body, err = pineText(ctx, s, t.run)
	}
	if err != nil {
		return "", "", err
	}
	body += took + "。"
	if t.kind == "backtest" {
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
 LEFT JOIN instruments i ON i.symbol=x.symbol ORDER BY x.date DESC,x.sort_value `+order+` NULLS LAST,x.symbol LIMIT $2`, run, taskNames)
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
