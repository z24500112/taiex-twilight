package httpapi

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"net/http"
	"strconv"
	"strings"
	"time"
	"twstock/internal/marketdata"
	"twstock/internal/provider"
	"twstock/internal/research"
	"twstock/internal/store"
)

func (s *Server) ruleFields(w http.ResponseWriter, r *http.Request) {
	write(w, 200, map[string]any{"items": research.Fields, "defaults": research.DefaultDefinition(), "screening_defaults": research.DefaultScreen(), "engine_version": research.EngineVersion})
}
func (s *Server) strategies(w http.ResponseWriter, r *http.Request) {
	if r.Method == "GET" {
		rows, e := s.S.JSON(r.Context(), `SELECT to_jsonb(t)-'deleted_at' FROM strategies t WHERE user_id=$1 AND deleted_at IS NULL ORDER BY updated_at DESC,id DESC`, user(r).ID)
		if e != nil {
			s.dbError(w, e)
			return
		}
		write(w, 200, map[string]any{"items": rows})
		return
	}
	var body struct {
		Name       string              `json:"name"`
		Definition research.Definition `json:"definition"`
	}
	if !decode(w, r, &body) {
		return
	}
	body.Name = strings.TrimSpace(body.Name)
	if body.Name == "" || len([]rune(body.Name)) > 100 {
		fail(w, 400, "策略名稱需為1～100字")
		return
	}
	body.Definition.Combo = nil
	body.Definition.Normalize()
	if e := body.Definition.Validate(); e != nil {
		fail(w, 400, e.Error())
		return
	}
	b, _ := json.Marshal(body.Definition)
	var sid int64
	var e error
	if r.Method == "PUT" {
		e = s.S.DB.QueryRow(r.Context(), `UPDATE strategies SET name=$1,draft=$2,updated_at=now() WHERE id=$3 AND user_id=$4 AND deleted_at IS NULL RETURNING id`, body.Name, b, r.PathValue("id"), user(r).ID).Scan(&sid)
	} else {
		e = s.S.DB.QueryRow(r.Context(), `INSERT INTO strategies(user_id,name,draft) VALUES($1,$2,$3) RETURNING id`, user(r).ID, body.Name, b).Scan(&sid)
	}
	if e != nil {
		fail(w, 404, "找不到可修改的策略")
		return
	}
	write(w, 200, map[string]any{"id": sid})
}
func (s *Server) strategyVersions(w http.ResponseWriter, r *http.Request) {
	sid := r.PathValue("id")
	if r.Method == "GET" {
		rows, e := s.S.JSON(r.Context(), `SELECT to_jsonb(v) FROM strategy_versions v JOIN strategies s ON s.id=v.strategy_id WHERE s.id=$1 AND s.user_id=$2 AND s.deleted_at IS NULL ORDER BY v.version DESC`, sid, user(r).ID)
		if e != nil {
			s.dbError(w, e)
			return
		}
		write(w, 200, map[string]any{"items": rows})
		return
	}
	tx, e := s.S.DB.Begin(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer tx.Rollback(r.Context())
	var draft []byte
	if e = tx.QueryRow(r.Context(), `SELECT draft FROM strategies WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE`, sid, user(r).ID).Scan(&draft); e != nil {
		fail(w, 404, "找不到策略")
		return
	}
	var d research.Definition
	if e = json.Unmarshal(draft, &d); e != nil {
		s.dbError(w, e)
		return
	}
	if msg, e := s.pinPool(r, tx, &d); e != nil {
		s.dbError(w, e)
		return
	} else if msg != "" {
		fail(w, 400, msg)
		return
	}
	vid, version, e := addVersion(r.Context(), tx, sid, d)
	if e != nil {
		s.dbError(w, e)
		return
	}
	if e = tx.Commit(r.Context()); e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 201, map[string]any{"id": vid, "version": version})
}

// pinPool makes a draft ready to publish: its stock pool, from a 快速選股
// template or the watchlist, as it is now. The message says why it cannot be.
func (s *Server) pinPool(r *http.Request, tx pgx.Tx, d *research.Definition) (string, error) {
	d.Combo = nil
	d.Normalize()
	if e := d.Validate(); e != nil {
		return e.Error(), nil
	}
	if d.Screen != nil {
		// The version keeps the template as it is now, its watchlist scope
		// fixed into symbols: later edits to the template leave it be.
		if msg := s.pinScreen(r, tx, d); msg != "" {
			return msg, nil
		}
	}
	if d.WatchOnly {
		// The version keeps the stocks watched now: its pool, like its
		// conditions, no longer changes. Symbols typed with it narrow it.
		if d.Symbols == nil {
			d.Symbols = []string{}
		}
		var symbols []string
		if e := tx.QueryRow(r.Context(), `SELECT COALESCE(array_agg(i.symbol ORDER BY i.symbol),'{}') FROM instruments i
			WHERE i.kind IN ('stock','etf') AND ($3 OR i.kind<>'etf') AND i.market=ANY($4) AND (cardinality($5::text[])=0 OR i.symbol=ANY($5))
			AND CASE WHEN $2::bigint[] IS NULL THEN EXISTS(SELECT 1 FROM watchlists w WHERE w.symbol=i.symbol AND w.user_id=$1)
			ELSE EXISTS(SELECT 1 FROM watchlist_group_members m WHERE m.user_id=$1 AND m.symbol=i.symbol AND m.group_id=ANY($2)) END`,
			user(r).ID, d.WatchGroupIDs, d.IncludeETF, d.Markets, d.Symbols).Scan(&symbols); e != nil {
			return "", e
		}
		if len(symbols) == 0 {
			return "自選股裡沒有符合市場與股票代號設定的上市、上櫃股票，無法發布", nil
		}
		if len(symbols) > 3000 {
			return "自選股超過3000檔，請改選群組", nil
		}
		d.Symbols, d.WatchedOn = symbols, store.TaipeiNow().Format("2006-01-02")
	}
	return "", nil
}

// addVersion publishes a definition as the strategy's next version. The
// caller holds the strategy's row.
func addVersion(ctx context.Context, tx pgx.Tx, strategy any, d research.Definition) (id int64, version int, err error) {
	raw, err := json.Marshal(d)
	if err != nil {
		return 0, 0, err
	}
	err = tx.QueryRow(ctx, `INSERT INTO strategy_versions(strategy_id,version,definition) SELECT $1,COALESCE(max(version),0)+1,$2 FROM strategy_versions WHERE strategy_id=$1 RETURNING id,version`, strategy, raw).Scan(&id, &version)
	return
}
func (s *Server) strategyPreview(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Definition research.Definition `json:"definition"`
		Symbol     string              `json:"symbol"`
		Date       string              `json:"date"`
	}
	if !decode(w, r, &b) {
		return
	}
	b.Definition.Normalize()
	if e := b.Definition.Validate(); e != nil {
		fail(w, 400, e.Error())
		return
	}
	if e := research.CheckRange(b.Date, b.Date); e != nil {
		fail(w, 400, e.Error())
		return
	}
	d := b.Definition
	d.Symbols = []string{b.Symbol}
	inst, e := research.Universe(r.Context(), s.S, d, b.Date, b.Date)
	if e != nil {
		s.dbError(w, e)
		return
	}
	// A current session can have official minute bars before its daily close arrives.
	if len(inst) == 0 && d.Type == "intraday" {
		var item research.Instrument
		err := s.S.DB.QueryRow(r.Context(), `SELECT i.symbol,i.name,coalesce(mp.market,i.market),i.kind FROM instruments i
          LEFT JOIN LATERAL (SELECT market FROM market_periods WHERE symbol=i.symbol AND from_date<=$2::date AND (to_date IS NULL OR to_date>=$2::date) ORDER BY from_date DESC LIMIT 1) mp ON true
          WHERE i.symbol=$1 AND coalesce(mp.market,i.market)=ANY($3) AND (i.kind='stock' OR ($4 AND i.kind='etf'))
          AND EXISTS(SELECT 1 FROM official_minutes WHERE symbol=i.symbol AND date=$2::date AND session='regular')`,
			b.Symbol, b.Date, d.Markets, d.IncludeETF).Scan(&item.Symbol, &item.Name, &item.Market, &item.Kind)
		if err == nil {
			inst = append(inst, item)
		} else if !errors.Is(err, pgx.ErrNoRows) {
			s.dbError(w, err)
			return
		}
	}
	if len(inst) == 0 {
		fail(w, 404, "策略適用範圍內，所選交易日尚無可判定的正式行情")
		return
	}
	input, e := research.Load(r.Context(), s.S, d, inst[0], b.Date, b.Date)
	if e != nil {
		s.dbError(w, e)
		return
	}
	bars := input.Daily
	if d.Type == "intraday" {
		bars = research.MinuteSignals(input, d)
	}
	i := len(bars) - 1
	for i >= 0 && (bars[i].Date != b.Date || bars[i].Close <= 0 || bars[i].Forming) {
		i--
	}
	if i < 0 {
		fail(w, 409, "所選交易日尚無可判定的正式行情")
		return
	}
	var pool map[string]any
	if d.Screen != nil {
		sd, msg := s.screenOf(r, d)
		if msg != "" {
			fail(w, 400, msg)
			return
		}
		if pool, e = research.PoolStatus(r.Context(), s.S, sd, b.Symbol, b.Date, user(r).ID); e != nil {
			s.dbError(w, e)
			return
		}
	}
	sets := []map[string]any{}
	for _, set := range d.ConditionSets() {
		sets = append(sets, map[string]any{"name": set.Name, "entry": research.Evaluate(set.Entry, bars, i), "exit": research.Evaluate(set.Exit, bars, i),
			"hold_days": set.HoldDays, "stop_loss": set.StopLoss, "take_profit": set.TakeProfit})
	}
	write(w, 200, map[string]any{"entry": research.Evaluate(d.Entry, bars, i), "exit": research.Evaluate(d.Exit, bars, i), "sets": sets, "pool": pool, "values": bars[i].Values, "field_info": bars[i].FieldInfo, "date": bars[i].Key, "engine_version": research.EngineVersion, "historical_basis": "依保存修訂重建，不代表當年內容快照"})
}

type runRequest struct {
	VersionID   int64  `json:"version_id"`
	Start       string `json:"start"`
	End         string `json:"end"`
	FillMissing bool   `json:"fill_missing"`
}

func (s *Server) ownedVersion(r *http.Request, id int64) (research.Definition, error) {
	var b []byte
	e := s.S.DB.QueryRow(r.Context(), `SELECT v.definition FROM strategy_versions v JOIN strategies s ON s.id=v.strategy_id WHERE v.id=$1 AND s.user_id=$2 AND s.deleted_at IS NULL`, id, user(r).ID).Scan(&b)
	var d research.Definition
	if e == nil {
		e = json.Unmarshal(b, &d)
	}
	return d, e
}
func (s *Server) backtestPreflight(w http.ResponseWriter, r *http.Request) {
	var b runRequest
	if !decode(w, r, &b) {
		return
	}
	if b.FillMissing && !user(r).admin() {
		fail(w, 403, "補抓資料僅限管理者；請使用現有資料執行回測")
		return
	}
	d, e := s.ownedVersion(r, b.VersionID)
	if e != nil {
		fail(w, 404, "找不到策略版本")
		return
	}
	if d.Screen != nil {
		result, e := research.InspectScreened(r.Context(), s.S, d, b.Start, b.End, user(r).ID)
		if e != nil {
			fail(w, 400, e.Error())
			return
		}
		write(w, 200, result)
		return
	}
	result, e := research.Inspect(r.Context(), s.S, d, b.Start, b.End)
	if e != nil {
		fail(w, 400, e.Error())
		return
	}
	write(w, 200, result)
}

// backtestCheck says, before a backtest starts, which data its conditions
// read is not in yet for its last days, as screening-check does.
func (s *Server) backtestCheck(w http.ResponseWriter, r *http.Request) {
	var b runRequest
	if !decode(w, r, &b) {
		return
	}
	d, err := s.ownedVersion(r, b.VersionID)
	if err != nil {
		fail(w, 404, "找不到策略版本")
		return
	}
	if err = research.CheckRange(b.Start, b.End); err != nil {
		fail(w, 400, err.Error())
		return
	}
	now := store.TaipeiNow()
	ready, err := research.CheckReadiness(r.Context(), s.S, research.StrategyNeed(d, b.Start, b.End, b.End >= now.Format("2006-01-02")), now)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, ready)
}
func (s *Server) backtests(w http.ResponseWriter, r *http.Request) {
	if r.Method == "GET" {
		page := boundedInt(r.URL.Query().Get("page"), 1, 1, 100000)
		size := 20
		rows, e := s.S.JSON(r.Context(), ownBacktests+` SELECT CASE WHEN m.batch IS NOT NULL THEN (SELECT `+batchRow+` FROM backtest_batches bt JOIN strategies s ON s.id=bt.strategy_id WHERE bt.id=m.batch)
			ELSE (SELECT jsonb_build_object('id',b.id,'name',s.name,'strategy_deleted',s.deleted_at IS NOT NULL,'version',v.version,'combo',v.definition->'combo'->>'name','type',v.definition->>'type','start',b.start_date,'end',b.end_date,'state',j.state,'message',j.message,'done',j.done,'total',j.total,'job_id',j.id,'created_at',b.created_at,'result',b.result,'fill',`+fillProgress("j")+`,
			'shared_at',b.shared_at,'comments',(SELECT count(*) FROM backtest_comments c WHERE c.backtest_id=b.id),'unread',`+unreadComments+`) FROM backtests b JOIN strategy_versions v ON v.id=b.version_id JOIN strategies s ON s.id=v.strategy_id JOIN jobs j ON j.id=b.job_id WHERE b.id=m.run) END FROM mine m ORDER BY m.began DESC LIMIT $2 OFFSET $3`, user(r).ID, size, (page-1)*size)
		if e != nil {
			s.dbError(w, e)
			return
		}
		var total int
		s.S.DB.QueryRow(r.Context(), ownBacktests+` SELECT count(*) FROM mine`, user(r).ID).Scan(&total)
		write(w, 200, map[string]any{"items": rows, "page": page, "total": total, "total_pages": max(1, (total+size-1)/size)})
		return
	}
	var b runRequest
	if !decode(w, r, &b) {
		return
	}
	if b.FillMissing && !user(r).admin() {
		fail(w, 403, "補抓資料僅限管理者；請使用現有資料執行回測")
		return
	}
	d, e := s.ownedVersion(r, b.VersionID)
	if e != nil {
		fail(w, 404, "找不到策略版本")
		return
	}
	if e = d.Validate(); e != nil {
		fail(w, 400, e.Error())
		return
	}
	if e = research.CheckRange(b.Start, b.End); e != nil {
		fail(w, 400, e.Error())
		return
	}
	tx, e := s.S.DB.Begin(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer tx.Rollback(r.Context())
	rid, jid, e := research.QueueBacktest(r.Context(), tx, user(r).ID, b.VersionID, b.Start, b.End, b.FillMissing)
	if e != nil {
		s.dbError(w, e)
		return
	}
	if e = tx.Commit(r.Context()); e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 202, map[string]any{"id": rid, "job_id": jid})
}

// backtestVisible is who reads backtest b: its owner ($2), and every member
// while it is shared by an active member.
const backtestVisible = `(b.user_id=$2 OR (b.shared_at IS NOT NULL AND EXISTS(SELECT 1 FROM users o WHERE o.id=b.user_id AND o.status='active')))`

// backtestReadable adds an administrator ($3), who reads every member's
// backtest from the data center (user, 2026-12-21): the report and its
// comments, never copying, commenting or sharing for its owner.
const backtestReadable = `($3 OR ` + backtestVisible + `)`

func (s *Server) backtestResult(w http.ResponseWriter, r *http.Request) {
	rid := r.PathValue("id")
	rows, e := s.S.JSON(r.Context(), `SELECT (to_jsonb(b)-'checkpoint'-'snapshot'-'user_id')||jsonb_build_object('state',j.state,'message',j.message,'done',j.done,'total',j.total,'definition',v.definition,'name',s.name,'strategy_deleted',s.deleted_at IS NOT NULL,'version',v.version,'fill',`+fillProgress("j")+`,
		'owner',u.username,'mine',b.user_id=$2,'comments',(SELECT count(*) FROM backtest_comments c WHERE c.backtest_id=b.id),
		'batch',(SELECT bt.id FROM backtest_batch_items i JOIN backtest_batches bt ON bt.id=i.batch_id WHERE i.run_id=b.id AND ($3 OR `+batchVisible+`))) FROM backtests b JOIN jobs j ON j.id=b.job_id JOIN strategy_versions v ON v.id=b.version_id JOIN strategies s ON s.id=v.strategy_id JOIN users u ON u.id=b.user_id WHERE b.id=$1 AND `+backtestReadable, rid, user(r).ID, user(r).admin())
	if e != nil {
		s.dbError(w, e)
		return
	}
	if len(rows) == 0 {
		fail(w, 404, "找不到回測")
		return
	}
	section := r.PathValue("section")
	if section == "" {
		write(w, 200, rows[0])
		return
	}
	if section == "pool" {
		id, _ := strconv.ParseInt(rid, 10, 64)
		day, err := research.PoolDay(r.Context(), s.S, id, r.URL.Query().Get("date"))
		if err != nil {
			fail(w, 400, err.Error())
			return
		}
		write(w, 200, day)
		return
	}
	if section == "analysis" {
		id, _ := strconv.ParseInt(rid, 10, 64)
		analysis, err := research.AnalyzeBacktest(r.Context(), s.S, id)
		if err != nil {
			s.dbError(w, err)
			return
		}
		write(w, 200, analysis)
		return
	}
	// 條件分析: how each entry stood to the entry conditions.
	if section == "conditions" {
		id, _ := strconv.ParseInt(rid, 10, 64)
		analysis, err := research.AnalyzeConditions(r.Context(), s.S, id)
		if err != nil {
			s.dbError(w, err)
			return
		}
		write(w, 200, analysis)
		return
	}
	// One trade, by its stock and time: a round trip's signal evidence.
	if q := r.URL.Query(); section == "trades" && q.Get("symbol") != "" && q.Get("key") != "" {
		data, err := s.S.JSON(r.Context(), `SELECT x FROM backtest_steps s CROSS JOIN LATERAL jsonb_array_elements(s.trades) WITH ORDINALITY a(x,n)
			WHERE run_id=$1 AND x->>'symbol'=$2 AND x->>'key'=$3 ORDER BY step_key,n`, rid, q.Get("symbol"), q.Get("key"))
		if err != nil {
			s.dbError(w, err)
			return
		}
		write(w, 200, map[string]any{"items": data, "page": 1, "page_size": len(data), "has_more": false})
		return
	}
	column := ""
	switch section {
	case "trades", "export":
		column = "trades"
	case "diagnostics":
		column = "diagnostics"
	case "equity":
		column = "equity"
	default:
		fail(w, 404, "找不到回測報表")
		return
	}
	page := boundedInt(r.URL.Query().Get("page"), 1, 1, 100000)
	maxSize := 1000
	if section == "equity" {
		maxSize = 4000
	}
	size := boundedInt(r.URL.Query().Get("page_size"), 100, 1, maxSize)
	offset := (page - 1) * size
	query := `SELECT x FROM backtest_steps s CROSS JOIN LATERAL jsonb_array_elements(s.` + column + `) WITH ORDINALITY a(x,n) WHERE run_id=$1 ORDER BY step_key,n LIMIT $2 OFFSET $3`
	if column == "equity" {
		query = `SELECT equity FROM backtest_steps WHERE run_id=$1 ORDER BY step_key LIMIT $2 OFFSET $3`
	}
	if section == "export" {
		size = 1000
		offset = 0
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="backtest-`+rid+`.csv"`)
		w.Write([]byte{0xef, 0xbb, 0xbf})
		writer := csv.NewWriter(w)
		writer.Write([]string{"symbol", "side", "key", "signal", "shares", "price", "fee", "tax", "profit", "reason"})
		for {
			data, e := s.S.JSON(r.Context(), query, rid, size, offset)
			if e != nil {
				break
			}
			for _, row := range data {
				line := []string{}
				for _, k := range []string{"symbol", "side", "key", "signal", "shares", "price", "fee", "tax", "profit", "reason"} {
					v := fmt.Sprint(row[k])
					if strings.HasPrefix(v, "=") || strings.HasPrefix(v, "+") || strings.HasPrefix(v, "-") || strings.HasPrefix(v, "@") {
						v = "'" + v
					}
					line = append(line, v)
				}
				writer.Write(line)
			}
			if len(data) < size {
				break
			}
			offset += size
		}
		writer.Flush()
		return
	}
	data, e := s.S.JSON(r.Context(), query, rid, size, offset)
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"items": data, "page": page, "page_size": size, "has_more": len(data) == size})
}
func (s *Server) workbenchPreferences(w http.ResponseWriter, r *http.Request) {
	if r.Method == "GET" {
		var b []byte
		e := s.S.DB.QueryRow(r.Context(), `SELECT value FROM user_workbench_preferences WHERE user_id=$1`, user(r).ID).Scan(&b)
		if e != nil {
			write(w, 200, map[string]any{"value": map[string]any{}})
			return
		}
		write(w, 200, map[string]any{"value": json.RawMessage(b)})
		return
	}
	var body struct {
		Value map[string]any `json:"value"`
	}
	if !decode(w, r, &body) {
		return
	}
	b, _ := json.Marshal(body.Value)
	if len(b) > 16000 {
		fail(w, 400, "版面設定過大")
		return
	}
	if panels, ok := body.Value["panels"]; ok {
		p, valid := panels.(map[string]any)
		if !valid {
			fail(w, 400, "副圖設定格式錯誤")
			return
		}
		h, valid := p["height"].(float64)
		if !valid || h < 100 || h > 320 {
			fail(w, 400, "副圖高度需介於100至320")
			return
		}
		order, valid := p["order"].([]any)
		seen := map[string]bool{}
		if !valid || (len(order) < 3 || len(order) > 6) {
			fail(w, 400, "副圖順序需包含三個不同指標")
			return
		}
		for _, v := range order {
			k, ok := v.(string)
			if !ok || (k != "bandwidth" && k != "kd" && k != "macd" && k != "volume_ratio" && k != "holders" && k != "margin_ratio") || seen[k] {
				fail(w, 400, "副圖順序無效")
				return
			}
			seen[k] = true
		}
		for _, k := range []string{"volume", "institutional"} {
			if _, ok := p[k].(bool); !ok {
				fail(w, 400, "顯示設定需為布林值")
				return
			}
		}
		if setting, present := p["brokerBranchCounts"]; present {
			if _, ok := setting.(bool); !ok {
				fail(w, 400, "買賣家數差顯示設定需為布林值")
				return
			}
		}
	}
	_, e := s.S.DB.Exec(r.Context(), `INSERT INTO user_workbench_preferences(user_id,value) VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET value=excluded.value,updated_at=now()`, user(r).ID, b)
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"ok": true})
}
func (s *Server) jobSchedules(w http.ResponseWriter, r *http.Request) {
	if !user(r).admin() {
		counts, e := s.S.JSON(r.Context(), `SELECT jsonb_build_object('state',state,'count',count(*)) FROM jobs WHERE kind IN ('backtest','screening') AND created_by=$1 GROUP BY state`, user(r).ID)
		if e != nil {
			s.dbError(w, e)
			return
		}
		write(w, 200, map[string]any{"items": []any{}, "counts": counts, "server_time": store.TaipeiNow()})
		return
	}
	now := store.TaipeiNow()
	items := []map[string]any{}
	for _, entry := range provider.ReleaseSchedules() {
		next := entry.Due(now)
		if !next.After(now) {
			next = next.AddDate(0, 0, 1)
		}
		for i := 0; i < 370; i++ {
			var open, closed bool
			if e := s.S.DB.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM calendar WHERE date=$1 AND is_open),EXISTS(SELECT 1 FROM market_holidays WHERE date=$1) OR EXISTS(SELECT 1 FROM calendar WHERE date=$1 AND market='all' AND NOT is_open)`, next.Format("2006-01-02")).Scan(&open, &closed); e != nil {
				s.dbError(w, e)
				return
			}
			if entry.Allowed(next, open, closed) {
				break
			}
			next = next.AddDate(0, 0, 1)
		}
		runs, e := s.S.JSON(r.Context(), `SELECT to_jsonb(t) FROM(SELECT r.*,j.done,j.total,j.message,j.parallelism FROM dataset_schedule_runs r LEFT JOIN jobs j ON j.id=r.job_id WHERE dataset=$1 ORDER BY target_date DESC LIMIT 1)t`, entry.Dataset)
		if e != nil {
			s.dbError(w, e)
			return
		}
		item := map[string]any{"dataset": entry.Dataset, "name": entry.Name, "time": entry.Check, "published_time": entry.Published, "basis": entry.Basis, "next_run": next, "note": entry.Basis + "；" + entry.Query, "core": entry.Core, "on_demand": entry.OnDemand, "frequency": entry.Frequency, "weekdays": entry.Weekdays, "reference": entry.Reference}
		if entry.OnDemand {
			item["note"] = "按需下載；" + entry.Basis
		}
		if len(runs) > 0 {
			item["run"] = runs[0]
			item["last_run"] = runs[0]["started_at"]
		}
		items = append(items, item)
	}
	for _, sc := range marketdata.Schedules {
		due, _ := time.ParseInLocation("2006-01-02 15:04", now.Format("2006-01-02")+" "+sc.Time, marketdata.Taipei)
		if !due.After(now) {
			due = due.AddDate(0, 0, 1)
		}
		cal, _ := (marketdata.Repository{S: s.S}).Calendar(r.Context())
		for n := 0; n < 30 && !cal[due.Format("2006-01-02")]; n++ {
			due = due.AddDate(0, 0, 1)
		}
		entry := map[string]any{"dataset": sc.Dataset, "name": sc.Name, "time": sc.Time, "published_time": sc.Published, "note": sc.Note, "next_run": due, "frequency": "daily", "basis": "指數／期貨獨立排程"}
		runs, e := s.S.JSON(r.Context(), `SELECT to_jsonb(t) FROM (SELECT m.date target_date,m.due_at,m.job_id,j.state,j.started_at,j.updated_at finished_at,j.next_run next_retry,j.done,j.total,j.message FROM market_schedule_runs m JOIN jobs j ON j.id=m.job_id WHERE m.dataset=$1 ORDER BY m.date DESC LIMIT 1)t`, sc.Dataset)
		if e != nil {
			s.dbError(w, e)
			return
		}
		if len(runs) > 0 {
			entry["run"] = runs[0]
			entry["last_run"] = runs[0]["started_at"]
		}
		items = append(items, entry)
	}
	// An administrator's counts include every member's screenings and backtests.
	counts, e := s.S.JSON(r.Context(), `WITH visible AS(SELECT * FROM jobs)
 SELECT jsonb_build_object('state',CASE WHEN resolved_at IS NOT NULL THEN 'resolved' ELSE state END,'count',count(*))
 FROM visible GROUP BY CASE WHEN resolved_at IS NOT NULL THEN 'resolved' ELSE state END
 UNION ALL SELECT jsonb_build_object('state','data_pending','count',count(*)) FROM visible j
 WHERE EXISTS(SELECT 1 FROM job_items i WHERE i.job_id=j.id AND i.state='pending' AND i.retry_kind IN ('source_missing','publication'))`)
	if e != nil {
		s.dbError(w, e)
		return
	}
	priority, err := s.S.PostcloseStatus(r.Context(), now)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"items": items, "counts": counts, "server_time": now, "postclose_priority": priority})
}

// screenOf is the template a strategy's pool follows: a version's, as it was
// published, or a draft's as the member's template is now.
func (s *Server) screenOf(r *http.Request, d research.Definition) (research.ScreenDefinition, string) {
	if d.Screen.Definition != nil {
		return *d.Screen.Definition, ""
	}
	var raw []byte
	if err := s.S.DB.QueryRow(r.Context(), `SELECT definition FROM screeners WHERE id=$1 AND user_id=$2`, d.Screen.ScreenerID, user(r).ID).Scan(&raw); err != nil {
		return research.ScreenDefinition{}, "找不到策略連動的選股範本，請重新選擇自己的範本"
	}
	var sd research.ScreenDefinition
	json.Unmarshal(raw, &sd)
	if sd.Pine != nil {
		return sd, "Pine 腳本選股範本不能連動策略"
	}
	return sd, ""
}

// pinScreen puts a published version's template into it, as it is now: a
// watchlist scope fixed into the stocks watched now, the strategy's markets
// those of the template's that trade. It returns why it cannot.
func (s *Server) pinScreen(r *http.Request, tx pgx.Tx, d *research.Definition) string {
	var name string
	var raw []byte
	if err := tx.QueryRow(r.Context(), `SELECT name,definition FROM screeners WHERE id=$1 AND user_id=$2`, d.Screen.ScreenerID, user(r).ID).Scan(&name, &raw); err != nil {
		return "找不到策略連動的選股範本，請重新選擇自己的範本"
	}
	var sd research.ScreenDefinition
	if err := json.Unmarshal(raw, &sd); err != nil {
		return "選股範本內容無法讀取"
	}
	if sd.Pine != nil {
		return "Pine 腳本選股範本不能連動策略"
	}
	if sd.WatchOnly {
		if sd.Symbols == nil {
			sd.Symbols = []string{}
		}
		var symbols []string
		if err := tx.QueryRow(r.Context(), `SELECT COALESCE(array_agg(i.symbol ORDER BY i.symbol),'{}') FROM instruments i
			WHERE i.kind IN ('stock','etf') AND ($3 OR i.kind<>'etf') AND (cardinality($4::text[])=0 OR i.symbol=ANY($4))
			AND CASE WHEN $2::bigint[] IS NULL THEN EXISTS(SELECT 1 FROM watchlists w WHERE w.symbol=i.symbol AND w.user_id=$1)
			ELSE EXISTS(SELECT 1 FROM watchlist_group_members m WHERE m.user_id=$1 AND m.symbol=i.symbol AND m.group_id=ANY($2)) END`,
			user(r).ID, sd.WatchGroupIDs, sd.IncludeETF, sd.Symbols).Scan(&symbols); err != nil || len(symbols) == 0 {
			return "選股範本的自選股範圍目前沒有股票，無法發布"
		}
		sd.Symbols, sd.WatchOnly, sd.WatchGroupIDs = symbols, false, nil
	}
	markets := []string{}
	for _, m := range sd.Markets {
		if m == "twse" || m == "tpex" {
			markets = append(markets, m)
		}
	}
	if len(markets) == 0 {
		return "選股範本的市場沒有上市或上櫃，回測無法交易"
	}
	d.Markets, d.IncludeETF, d.Symbols, d.WatchOnly, d.WatchGroupIDs = markets, sd.IncludeETF, []string{}, false, nil
	d.Screen.Name, d.Screen.Definition = name, &sd
	if err := d.Validate(); err != nil {
		return err.Error()
	}
	return ""
}
