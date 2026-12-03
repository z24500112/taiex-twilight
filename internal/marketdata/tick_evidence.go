package marketdata

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"golang.org/x/text/encoding/traditionalchinese"
	"twstock/internal/store"
)

type tickSession struct{ contract, session string }
type tickVolumes map[tickSession]map[string]int64

// The exchange archive is named for the trading day. Its rows carry the
// physical date, including Friday evening and Saturday morning for Monday.
func parseTXArchive(data []byte, day string, c Calendar) (tickVolumes, error) {
	archive, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, err
	}
	filename := "Daily_" + strings.ReplaceAll(day, "-", "_") + ".csv"
	if len(archive.File) != 1 || archive.File[0].Name != filename || archive.File[0].UncompressedSize64 > 512<<20 {
		return nil, fmt.Errorf("期交所檔名、日期或大小不符：%s", day)
	}
	f, err := archive.File[0].Open()
	if err != nil {
		return nil, err
	}
	defer f.Close()
	r := csv.NewReader(f)
	r.ReuseRecord = true
	head, err := r.Read()
	if err != nil {
		return nil, err
	}
	want := []string{"成交日期", "商品代號", "到期月份(週別)", "成交時間", "成交價格", "成交數量(B+S)"}
	for i, w := range want {
		if len(head) <= i {
			return nil, fmt.Errorf("期交所逐筆欄位不足")
		}
		v, err := traditionalchinese.Big5.NewDecoder().String(head[i])
		if err != nil || strings.TrimSpace(v) != w {
			return nil, fmt.Errorf("期交所逐筆欄位不符：%s", w)
		}
	}
	prior, ok := c.Previous(Day(day))
	if !ok {
		return nil, fmt.Errorf("缺少 %s 的前一交易日日曆", day)
	}
	daytime := Day(day).Format("20060102")
	night := prior.Format("20060102")
	morning := prior.AddDate(0, 0, 1).Format("20060102")
	volumes := tickVolumes{}
	for {
		row, err := r.Read()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		if strings.TrimSpace(row[1]) != "TX" {
			continue
		}
		month := strings.TrimSpace(row[2])
		if strings.Contains(month, "/") {
			continue
		}
		if !monthPattern.MatchString(month) {
			return nil, fmt.Errorf("無法辨識臺指期月份 %q", month)
		}
		date, clock := strings.TrimSpace(row[0]), strings.TrimSpace(row[3])
		if len(clock) != 6 {
			return nil, fmt.Errorf("逐筆成交時間格式錯誤")
		}
		if _, err = time.Parse("150405", clock); err != nil {
			return nil, err
		}
		sess := "night"
		switch {
		case date == daytime && clock >= "084500" && clock <= "134559":
			sess = "day"
		case date == night && clock >= "150000", date == morning && clock <= "050059":
		default:
			return nil, fmt.Errorf("逐筆資料不屬於交易日 %s：%s %s", day, date, clock)
		}
		qty, err := strconv.ParseInt(strings.TrimSpace(row[5]), 10, 64)
		if err != nil || qty <= 0 || qty%2 != 0 {
			return nil, fmt.Errorf("期交所 B+S 口數格式錯誤")
		}
		k := tickSession{month, sess}
		if volumes[k] == nil {
			volumes[k] = map[string]int64{}
		}
		volumes[k][date+clock[:4]] += qty / 2
	}
	if len(volumes) == 0 {
		return nil, fmt.Errorf("期交所檔案無臺指期單式成交")
	}
	return volumes, nil
}

// Reserve rechecks durably. A failed fetch never removes a previously verified archive.
func (w *Worker) refreshTickArchive(ctx context.Context, day string, c Calendar) error {
	w.archiveMu.Lock()
	defer w.archiveMu.Unlock()
	var recent bool
	err := w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM (SELECT date FROM market_calendar WHERE is_open AND date<=
 (now() AT TIME ZONE 'Asia/Taipei')::date ORDER BY date DESC LIMIT 30)d WHERE date=$1)`, day).Scan(&recent)
	if err != nil || !recent {
		return err
	}
	res, err := w.S.DB.Exec(ctx, `INSERT INTO tx_tick_archives(trading_date,next_check) VALUES($1,now()+interval '10 minutes') ON CONFLICT(trading_date) DO UPDATE SET next_check=excluded.next_check WHERE tx_tick_archives.next_check<=now()`, day)
	if err != nil || res.RowsAffected() == 0 {
		return err
	}
	address := "https://www.taifex.com.tw/file/taifex/Dailydownload/DailydownloadCSV/Daily_" + strings.ReplaceAll(day, "-", "_") + ".zip"
	data, err := w.fetchTickArchive(ctx, address)
	var series tickVolumes
	if err == nil {
		series, err = parseTXArchive(data, day, c)
	}
	if err != nil {
		if _, e := w.S.DB.Exec(ctx, `UPDATE tx_tick_archives SET last_error=$2 WHERE trading_date=$1`, day, err.Error()); e != nil {
			return e
		}
		return err
	}
	sum := sha256.Sum256(data)
	return pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM tx_tick_sessions WHERE trading_date=$1`, day); err != nil {
			return err
		}
		batch := &pgx.Batch{}
		for k, minutes := range series {
			v, err := json.Marshal(minutes)
			if err != nil {
				return err
			}
			batch.Queue(`INSERT INTO tx_tick_sessions(trading_date,contract,session,volumes) VALUES($1,$2,$3,$4)`, day, k.contract, k.session, v)
		}
		if err := tx.SendBatch(ctx, batch).Close(); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE tx_tick_archives SET sha256=$2,fetched_at=now(),next_check=now()+interval '12 hours',last_error='' WHERE trading_date=$1`, day, hex.EncodeToString(sum[:]))
		return err
	})
}

func (w *Worker) fetchTickArchive(ctx context.Context, address string) ([]byte, error) {
	release, err := w.S.SourceRequest(ctx, address)
	if err != nil {
		return nil, err
	}
	var cooldown time.Duration
	defer func() { release(cooldown) }()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, err
	}
	response, err := (&http.Client{Timeout: 45 * time.Second}).Do(req)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode == 429 {
		cooldown = store.SourceRetryAfter(response.Header.Get("Retry-After"))
	}
	if response.StatusCode != 200 {
		return nil, fmt.Errorf("期交所逐筆檔 HTTP %d", response.StatusCode)
	}
	const limit = 96 << 20
	b, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
	if len(b) > limit {
		return nil, fmt.Errorf("逐筆檔超出大小限制")
	}
	return b, err
}

type physicalSession struct{ day, session string }

func futuresSessions(t Task, c Calendar) []physicalSession {
	var sessions []physicalSession
	for _, clock := range []string{"00:00", "08:45", "15:00"} {
		day, sess, _, _, ok := c.Session(stamp(t.Start, clock), "TX")
		if ok && (t.Through == "" || day <= t.Through) {
			sessions = append(sessions, physicalSession{day, sess})
		}
	}
	return sessions
}

func (w *Worker) refreshTaskArchives(ctx context.Context, t Task, c Calendar, now time.Time) error {
	days := map[string]bool{}
	for _, s := range futuresSessions(t, c) {
		if !now.Before(stamp(s.day, "16:40")) {
			days[s.day] = true
		}
	}
	ordered := make([]string, 0, len(days))
	for d := range days {
		ordered = append(ordered, d)
	}
	sort.Strings(ordered)
	for _, d := range ordered {
		if err := w.refreshTickArchive(ctx, d, c); err != nil {
			return err
		}
	}
	return nil
}

// Resolve the original leased item using already stored official bars. Every
// requested physical slice must match the exchange minute-by-minute.
func (w *Worker) finishVerifiedFutures(ctx context.Context, t Task, c Calendar, now time.Time) (bool, error) {
	expiries, err := (Repository{w.S}).Expiries(ctx, c)
	if err != nil {
		return false, err
	}
	tx, err := w.S.DB.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	var id int64
	if err = tx.QueryRow(ctx, `SELECT id FROM job_items WHERE id=$1 AND execution_id=$2 AND state='running' AND lease_until>now() FOR UPDATE`, t.ID, t.Execution).Scan(&id); err != nil {
		return false, err
	}
	if err = lockFuturesDay(ctx, tx, t.Start); err != nil {
		return false, err
	}
	full := t
	full.Through = ""
	scoped, all, unpublished := 0, true, false
	for _, part := range futuresSessions(full, c) {
		required := t.Through == "" || part.day <= t.Through
		if now.Before(stamp(part.day, "16:40")) {
			if required {
				return false, nil
			}
			unpublished = true
			continue
		}
		var matches bool
		if err = tx.QueryRow(ctx, `SELECT coalesce(tx_tick_volume_matches($1,$2,$3,$4),false)`, Near(part.day, expiries), part.day, part.session, t.Start).Scan(&matches); err != nil {
			return false, err
		}
		if required {
			if !matches {
				return false, nil
			}
			scoped++
		}
		all = all && matches
	}
	if scoped == 0 {
		return false, nil
	}
	if all {
		state, message := "complete", "臺指期單式逐筆逐分核對相符，空白分鐘保留"
		if unpublished {
			state, message = "waiting_publication", "已發布時段逐筆核對相符，晚間時段由下一交易日盤後校正"
		}
		if _, err = tx.Exec(ctx, `UPDATE market_completeness SET state=$2,message=$3,checked_at=now() WHERE product='TX' AND dataset='future_minute' AND query_date=$1`, t.Start, state, message); err != nil {
			return false, err
		}
	}
	_, err = tx.Exec(ctx, `UPDATE job_items SET state='completed',retry_kind='',finished_at=now(),lease_until=NULL,
 message='排程所屬時段已與單式逐筆成交逐分核對，空白分鐘未補造 K 棒' WHERE id=$1`, id)
	if err != nil {
		return false, err
	}
	return true, tx.Commit(ctx)
}
func lockFuturesDay(ctx context.Context, tx pgx.Tx, date string) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('TX:future_minute:'||$1,0))`, date)
	return err
}
