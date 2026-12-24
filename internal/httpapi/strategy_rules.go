package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"

	"twstock/internal/research"
	"twstock/internal/store"
)

// 規則組合 (策略優化模組; user, 2026-12-24): the member's rules, a strategy's
// combinations of them, and the backtests that compare the combinations.

const (
	maxRules     = 300
	maxCombos    = 100
	maxBatch     = 20
	shownBatches = 10
)

// strategyRules lists the member's rules at their latest versions, with how
// many combinations of live strategies use each.
func (s *Server) strategyRules(w http.ResponseWriter, r *http.Request) {
	rows, err := s.S.JSON(r.Context(), `SELECT jsonb_build_object('id',r.id,'kind',r.kind,'name',r.name,'version',v.version,'version_id',v.id,'rule',v.rule,'updated_at',r.updated_at,
		'used',(SELECT count(*) FROM strategy_combos c JOIN strategies t ON t.id=c.strategy_id AND t.deleted_at IS NULL JOIN strategy_rule_versions x ON x.rule_id=r.id
			AND x.id IN (c.entry_version,c.exit_version,c.stop_version,c.hold_version,c.add_version)))
		FROM strategy_rules r JOIN LATERAL (SELECT * FROM strategy_rule_versions v WHERE v.rule_id=r.id ORDER BY version DESC LIMIT 1) v ON true
		WHERE r.user_id=$1 AND r.deleted_at IS NULL ORDER BY array_position(ARRAY['entry','exit','stop','hold','add'],r.kind),r.name,r.id`, user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"items": rows, "limit": maxRules})
}

// saveStrategyRule adds a rule, or renames one and, when what it says is
// different, gives it a new version.
func (s *Server) saveStrategyRule(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Kind string        `json:"kind"`
		Name string        `json:"name"`
		Rule research.Rule `json:"rule"`
	}
	if !decode(w, r, &b) {
		return
	}
	ctx, uid := r.Context(), user(r).ID
	b.Name = strings.TrimSpace(b.Name)
	if b.Name == "" || len([]rune(b.Name)) > 40 {
		fail(w, 400, "規則名稱需為 1～40 字")
		return
	}
	tx, err := s.S.DB.Begin(ctx)
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer tx.Rollback(ctx)
	id, change := pathID(r), r.Method == "PUT"
	if change {
		err = tx.QueryRow(ctx, `SELECT kind FROM strategy_rules WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE`, id, uid).Scan(&b.Kind)
		if errors.Is(err, pgx.ErrNoRows) {
			fail(w, 404, "找不到規則")
			return
		}
		if err != nil {
			s.dbError(w, err)
			return
		}
	}
	if err = research.ValidateRule(b.Kind, b.Rule); err != nil {
		fail(w, 400, err.Error())
		return
	}
	if change {
		_, err = tx.Exec(ctx, `UPDATE strategy_rules SET name=$2,updated_at=now() WHERE id=$1`, id, b.Name)
	} else {
		var have int
		if err = tx.QueryRow(ctx, `SELECT count(*) FROM strategy_rules WHERE user_id=$1 AND deleted_at IS NULL`, uid).Scan(&have); err == nil && have >= maxRules {
			fail(w, 409, fmt.Sprintf("規則最多 %d 個，請先刪除不用的", maxRules))
			return
		}
		if err == nil {
			err = tx.QueryRow(ctx, `INSERT INTO strategy_rules(user_id,kind,name) VALUES($1,$2,$3) RETURNING id`, uid, b.Kind, b.Name).Scan(&id)
		}
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	raw, _ := json.Marshal(b.Rule)
	if _, err = tx.Exec(ctx, `INSERT INTO strategy_rule_versions(rule_id,version,rule)
		SELECT $1,COALESCE((SELECT max(version) FROM strategy_rule_versions WHERE rule_id=$1),0)+1,$2::jsonb
		WHERE (SELECT rule FROM strategy_rule_versions WHERE rule_id=$1 ORDER BY version DESC LIMIT 1) IS DISTINCT FROM $2::jsonb`, id, raw); err != nil {
		s.dbError(w, err)
		return
	}
	var version int
	var versionID int64
	if err = tx.QueryRow(ctx, `SELECT version,id FROM strategy_rule_versions WHERE rule_id=$1 ORDER BY version DESC LIMIT 1`, id).Scan(&version, &versionID); err == nil {
		err = tx.Commit(ctx)
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"id": id, "version": version, "version_id": versionID})
}

// deleteStrategyRule takes a rule no combination uses out of the library.
func (s *Server) deleteStrategyRule(w http.ResponseWriter, r *http.Request) {
	ctx, id, uid := r.Context(), pathID(r), user(r).ID
	var used int
	err := s.S.DB.QueryRow(ctx, `SELECT count(DISTINCT c.id) FROM strategy_rules r JOIN strategy_rule_versions v ON v.rule_id=r.id
		JOIN strategy_combos c ON v.id IN (c.entry_version,c.exit_version,c.stop_version,c.hold_version,c.add_version)
		JOIN strategies t ON t.id=c.strategy_id AND t.deleted_at IS NULL WHERE r.id=$1 AND r.user_id=$2`, id, uid).Scan(&used)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if used > 0 {
		fail(w, 409, fmt.Sprintf("還有 %d 個組合使用這個規則，請先更換或刪除那些組合", used))
		return
	}
	tag, err := s.S.DB.Exec(ctx, `UPDATE strategy_rules SET deleted_at=now() WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL`, id, uid)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if tag.RowsAffected() == 0 {
		fail(w, 404, "找不到規則")
		return
	}
	write(w, 200, map[string]bool{"ok": true})
}

// strategyCombos lists a strategy's combinations, each with its rules at the
// versions it uses, and its latest comparisons.
func (s *Server) strategyCombos(w http.ResponseWriter, r *http.Request) {
	ctx, id := r.Context(), pathID(r)
	if ok, err := s.ownsStrategy(ctx, id, user(r).ID); err != nil {
		s.dbError(w, err)
		return
	} else if !ok {
		fail(w, 404, "找不到策略")
		return
	}
	combos, err := s.S.JSON(ctx, `SELECT jsonb_build_object('id',c.id,'name',c.name,'enabled',c.enabled,'rules',(SELECT COALESCE(jsonb_object_agg(r.kind,jsonb_build_object(
			'rule_id',r.id,'name',r.name,'version_id',v.id,'version',v.version,'rule',v.rule,'latest_id',l.id,'latest',l.version)),'{}')
		FROM strategy_rule_versions v JOIN strategy_rules r ON r.id=v.rule_id
		JOIN LATERAL (SELECT id,version FROM strategy_rule_versions x WHERE x.rule_id=r.id ORDER BY version DESC LIMIT 1) l ON true
		WHERE v.id IN (c.entry_version,c.exit_version,c.stop_version,c.hold_version,c.add_version)))
		FROM strategy_combos c WHERE c.strategy_id=$1 ORDER BY c.id`, id)
	if err != nil {
		s.dbError(w, err)
		return
	}
	batches, err := s.S.JSON(ctx, `SELECT jsonb_build_object('id',b.id,'start',b.start_date,'end',b.end_date,'created_at',b.created_at,'cancelled',b.cancelled_at IS NOT NULL,'completed',b.completed_at IS NOT NULL,
		'items',(SELECT jsonb_agg(jsonb_build_object('place',i.place,'name',i.name,'version',v.version,'combo',v.definition->'combo','run',i.run_id,'state',j.state,'message',j.message,'done',j.done,'total',j.total,
			'performance',r.result->'performance') ORDER BY i.place)
			FROM backtest_batch_items i JOIN strategy_versions v ON v.id=i.version_id LEFT JOIN backtests r ON r.id=i.run_id LEFT JOIN jobs j ON j.id=r.job_id WHERE i.batch_id=b.id))
		FROM backtest_batches b WHERE b.strategy_id=$1 ORDER BY b.id DESC LIMIT $2`, id, shownBatches)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"items": combos, "batches": batches, "limit": maxCombos, "batch_limit": maxBatch})
}

func (s *Server) ownsStrategy(ctx context.Context, id, uid int64) (ok bool, err error) {
	err = s.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM strategies WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL)`, id, uid).Scan(&ok)
	return
}

// comboBody is a combination as the page sends it: the version of the rule
// it uses of each kind, 0 for a kind it goes without.
type comboBody struct {
	Name    string           `json:"name"`
	Enabled *bool            `json:"enabled"`
	Rules   map[string]int64 `json:"rules"`
}

// check reads the combination's rules. The message says what is wrong.
func (b *comboBody) check(ctx context.Context, tx pgx.Tx, uid int64, base research.Definition) (string, error) {
	b.Name = strings.TrimSpace(b.Name)
	if b.Name == "" || len([]rune(b.Name)) > 40 {
		return "組合名稱需為 1～40 字", nil
	}
	rules := map[string]research.Rule{}
	for kind, version := range b.Rules {
		label, ok := research.RuleKindNames[kind]
		if !ok {
			return "規則類型不正確", nil
		}
		if version == 0 {
			delete(b.Rules, kind)
			continue
		}
		var raw []byte
		err := tx.QueryRow(ctx, `SELECT v.rule FROM strategy_rule_versions v JOIN strategy_rules r ON r.id=v.rule_id WHERE v.id=$1 AND r.user_id=$2 AND r.kind=$3 AND r.deleted_at IS NULL`, version, uid, kind).Scan(&raw)
		if errors.Is(err, pgx.ErrNoRows) {
			return "找不到選擇的" + label + "規則", nil
		}
		if err != nil {
			return "", err
		}
		var rule research.Rule
		if err = json.Unmarshal(raw, &rule); err != nil {
			return "", err
		}
		rules[kind] = rule
	}
	if _, err := research.ComposeCombo(base, b.Name, rules); err != nil {
		return err.Error(), nil
	}
	return "", nil
}

func (b comboBody) version(kind string) *int64 {
	if v := b.Rules[kind]; v > 0 {
		return &v
	}
	return nil
}

// draftOf reads the member's strategy and holds it. False when it is not theirs.
func draftOf(ctx context.Context, tx pgx.Tx, id, uid int64) (d research.Definition, ok bool, err error) {
	var raw []byte
	err = tx.QueryRow(ctx, `SELECT draft FROM strategies WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE`, id, uid).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return d, false, nil
	}
	if err == nil {
		err = json.Unmarshal(raw, &d)
	}
	return d, err == nil, err
}

func (s *Server) addStrategyCombos(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Combos []comboBody `json:"combos"`
	}
	if !decode(w, r, &b) {
		return
	}
	if len(b.Combos) == 0 || len(b.Combos) > maxCombos {
		fail(w, 400, "請選擇要建立的組合")
		return
	}
	ctx, uid, id := r.Context(), user(r).ID, pathID(r)
	ids := []int64{}
	msg, code := "", 0
	err := pgx.BeginFunc(ctx, s.S.DB, func(tx pgx.Tx) error {
		refuse := func(status int, text string) error { code, msg = status, text; return errRefused }
		base, ok, err := draftOf(ctx, tx, id, uid)
		if err != nil {
			return err
		}
		if !ok {
			return refuse(404, "找不到策略")
		}
		var have int
		if err = tx.QueryRow(ctx, `SELECT count(*) FROM strategy_combos WHERE strategy_id=$1`, id).Scan(&have); err != nil {
			return err
		}
		if have+len(b.Combos) > maxCombos {
			return refuse(409, fmt.Sprintf("每個策略最多 %d 個組合，目前有 %d 個", maxCombos, have))
		}
		for i := range b.Combos {
			c := &b.Combos[i]
			if text, err := c.check(ctx, tx, uid, base); err != nil {
				return err
			} else if text != "" {
				return refuse(400, text)
			}
			var made int64
			if err = tx.QueryRow(ctx, `INSERT INTO strategy_combos(strategy_id,name,enabled,entry_version,exit_version,stop_version,hold_version,add_version) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
				id, c.Name, c.Enabled == nil || *c.Enabled, c.version("entry"), c.version("exit"), c.version("stop"), c.version("hold"), c.version("add")).Scan(&made); err != nil {
				return err
			}
			ids = append(ids, made)
		}
		return nil
	})
	if errors.Is(err, errRefused) {
		fail(w, code, msg)
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 201, map[string]any{"ids": ids})
}

// errRefused ends a transaction whose request is refused.
var errRefused = errors.New("refused")

func (s *Server) changeStrategyCombo(w http.ResponseWriter, r *http.Request) {
	var b comboBody
	if !decode(w, r, &b) {
		return
	}
	ctx, uid, id := r.Context(), user(r).ID, pathID(r)
	msg, code := "", 0
	err := pgx.BeginFunc(ctx, s.S.DB, func(tx pgx.Tx) error {
		var strategy int64
		err := tx.QueryRow(ctx, `SELECT c.strategy_id FROM strategy_combos c JOIN strategies t ON t.id=c.strategy_id WHERE c.id=$1 AND t.user_id=$2 AND t.deleted_at IS NULL`, id, uid).Scan(&strategy)
		if errors.Is(err, pgx.ErrNoRows) {
			code, msg = 404, "找不到組合"
			return errRefused
		}
		if err != nil {
			return err
		}
		base, _, err := draftOf(ctx, tx, strategy, uid)
		if err != nil {
			return err
		}
		if msg, err = b.check(ctx, tx, uid, base); err != nil {
			return err
		} else if msg != "" {
			code = 400
			return errRefused
		}
		_, err = tx.Exec(ctx, `UPDATE strategy_combos SET name=$2,enabled=COALESCE($3,enabled),entry_version=$4,exit_version=$5,stop_version=$6,hold_version=$7,add_version=$8,updated_at=now() WHERE id=$1`,
			id, b.Name, b.Enabled, b.version("entry"), b.version("exit"), b.version("stop"), b.version("hold"), b.version("add"))
		return err
	})
	if errors.Is(err, errRefused) {
		fail(w, code, msg)
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"id": id})
}

func (s *Server) deleteStrategyCombo(w http.ResponseWriter, r *http.Request) {
	tag, err := s.S.DB.Exec(r.Context(), `DELETE FROM strategy_combos c USING strategies t WHERE c.id=$1 AND t.id=c.strategy_id AND t.user_id=$2 AND t.deleted_at IS NULL`, pathID(r), user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if tag.RowsAffected() == 0 {
		fail(w, 404, "找不到組合")
		return
	}
	write(w, 200, map[string]bool{"ok": true})
}

type comboRun struct {
	Combos      []int64 `json:"combos"`
	Start       string  `json:"start"`
	End         string  `json:"end"`
	FillMissing bool    `json:"fill_missing"`
}

// comboDefinitions are the strategies the chosen combinations make on base,
// in the order chosen. The message says why they cannot be made.
func comboDefinitions(ctx context.Context, tx pgx.Tx, strategy int64, base research.Definition, chosen []int64) ([]research.Definition, string, error) {
	if len(chosen) == 0 || len(chosen) > maxBatch {
		return nil, fmt.Sprintf("請選擇 1～%d 個組合", maxBatch), nil
	}
	out, seen := []research.Definition{}, map[int64]bool{}
	for _, id := range chosen {
		if seen[id] {
			return nil, "同一個組合只能選一次", nil
		}
		seen[id] = true
		source := research.ComboSource{ID: id, Rules: []research.ComboRule{}}
		rows, err := tx.Query(ctx, `SELECT c.name,r.kind,r.id,r.name,v.version,v.rule FROM strategy_combos c JOIN strategy_rule_versions v ON v.id IN (c.entry_version,c.exit_version,c.stop_version,c.hold_version,c.add_version)
			JOIN strategy_rules r ON r.id=v.rule_id WHERE c.id=$1 AND c.strategy_id=$2 ORDER BY array_position(ARRAY['entry','exit','stop','hold','add'],r.kind)`, id, strategy)
		if err != nil {
			return nil, "", err
		}
		rules := map[string]research.Rule{}
		for rows.Next() {
			var x research.ComboRule
			var raw []byte
			var rule research.Rule
			if err = rows.Scan(&source.Name, &x.Kind, &x.ID, &x.Name, &x.Version, &raw); err == nil {
				err = json.Unmarshal(raw, &rule)
			}
			if err != nil {
				rows.Close()
				return nil, "", err
			}
			rules[x.Kind] = rule
			source.Rules = append(source.Rules, x)
		}
		if err = rows.Err(); err != nil {
			return nil, "", err
		}
		if len(rules) == 0 {
			return nil, "找不到選擇的組合", nil
		}
		d, err := research.ComposeCombo(base, source.Name, rules)
		if err != nil {
			return nil, source.Name + "：" + err.Error(), nil
		}
		d.Combo = &source
		out = append(out, d)
	}
	return out, "", nil
}

// checkComboBacktests says which data the chosen combinations read is not in
// yet, as /backtests/check does for one version.
func (s *Server) checkComboBacktests(w http.ResponseWriter, r *http.Request) {
	var b comboRun
	if !decode(w, r, &b) {
		return
	}
	if err := research.CheckRange(b.Start, b.End); err != nil {
		fail(w, 400, err.Error())
		return
	}
	ctx, id := r.Context(), pathID(r)
	tx, err := s.S.DB.Begin(ctx)
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer tx.Rollback(ctx)
	base, ok, err := draftOf(ctx, tx, id, user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if !ok {
		fail(w, 404, "找不到策略")
		return
	}
	if base.Screen != nil {
		if msg := s.pinScreen(r, tx, &base); msg != "" {
			fail(w, 400, msg)
			return
		}
	}
	list, msg, err := comboDefinitions(ctx, tx, id, base, b.Combos)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if msg != "" {
		fail(w, 400, msg)
		return
	}
	now := store.TaipeiNow()
	need := research.StrategyNeed(list[0], b.Start, b.End, b.End >= now.Format("2006-01-02"))
	for _, d := range list[1:] {
		more := research.StrategyNeed(d, b.Start, b.End, false)
		for field := range more.Fields {
			need.Fields[field] = true
		}
		need.Earlier = need.Earlier || more.Earlier
	}
	ready, err := research.CheckReadiness(ctx, s.S, need, now)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, ready)
}

// runComboBacktests publishes a version for each chosen combination and
// queues their backtests, one of them at a time.
func (s *Server) runComboBacktests(w http.ResponseWriter, r *http.Request) {
	var b comboRun
	if !decode(w, r, &b) {
		return
	}
	if b.FillMissing && !user(r).admin() {
		fail(w, 403, "補抓資料僅限管理者；請使用現有資料執行回測")
		return
	}
	if err := research.CheckRange(b.Start, b.End); err != nil {
		fail(w, 400, err.Error())
		return
	}
	ctx, uid, id := r.Context(), user(r).ID, pathID(r)
	var batch int64
	msg, code := "", 0
	err := pgx.BeginFunc(ctx, s.S.DB, func(tx pgx.Tx) error {
		refuse := func(status int, text string) error { code, msg = status, text; return errRefused }
		base, ok, err := draftOf(ctx, tx, id, uid)
		if err != nil {
			return err
		}
		if !ok {
			return refuse(404, "找不到策略")
		}
		var open bool
		if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM backtest_batches WHERE strategy_id=$1 AND completed_at IS NULL)`, id).Scan(&open); err != nil {
			return err
		}
		if open {
			return refuse(409, "這個策略的上一批組合回測還沒結束，請等它完成或先停止")
		}
		if text, err := s.pinPool(r, tx, &base); err != nil {
			return err
		} else if text != "" {
			return refuse(400, text)
		}
		list, text, err := comboDefinitions(ctx, tx, id, base, b.Combos)
		if err != nil {
			return err
		}
		if text != "" {
			return refuse(400, text)
		}
		if err = tx.QueryRow(ctx, `INSERT INTO backtest_batches(user_id,strategy_id,start_date,end_date,fill_missing) VALUES($1,$2,$3::text::date,$4::text::date,$5) RETURNING id`, uid, id, b.Start, b.End, b.FillMissing).Scan(&batch); err != nil {
			return err
		}
		for i, d := range list {
			version, _, err := addVersion(ctx, tx, id, d)
			if err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, `INSERT INTO backtest_batch_items(batch_id,place,name,version_id) VALUES($1,$2,$3,$4)`, batch, i+1, d.Combo.Name, version); err != nil {
				return err
			}
		}
		return nil
	})
	if errors.Is(err, errRefused) {
		fail(w, code, msg)
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 202, map[string]any{"id": batch})
}

// cancelBacktestBatch stops a comparison from starting its next backtest;
// the one under way ends by itself.
func (s *Server) cancelBacktestBatch(w http.ResponseWriter, r *http.Request) {
	tag, err := s.S.DB.Exec(r.Context(), `UPDATE backtest_batches SET cancelled_at=now() WHERE id=$1 AND user_id=$2 AND completed_at IS NULL AND cancelled_at IS NULL`, pathID(r), user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if tag.RowsAffected() == 0 {
		fail(w, 404, "找不到進行中的組合回測")
		return
	}
	write(w, 200, map[string]bool{"ok": true})
}
