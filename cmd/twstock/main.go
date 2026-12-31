package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"github.com/redis/go-redis/v9"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	_ "time/tzdata"
	"twstock/internal/disposition"
	"twstock/internal/httpapi"
	"twstock/internal/jobs"
	"twstock/internal/marketcalendar"
	"twstock/internal/marketdata"
	"twstock/internal/news"
	"twstock/internal/notify"
	"twstock/internal/pinenotify"
	"twstock/internal/pinescreen"
	"twstock/internal/provider"
	"twstock/internal/r4"
	"twstock/internal/realtime"
	"twstock/internal/research"
	"twstock/internal/security"
	"twstock/internal/store"
)

func env(k, fallback string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return fallback
}
func main() {
	mode := "api"
	if len(os.Args) > 1 {
		mode = os.Args[1]
	}
	if mode == "healthcheck" {
		c := http.Client{Timeout: 3 * time.Second}
		req, _ := http.NewRequest("GET", "http://localhost:8080/api/v1/health", nil)
		if origin := os.Getenv("PUBLIC_ORIGIN"); origin != "" {
			if u, e := url.Parse(origin); e == nil {
				req.Host = u.Host
			}
		}
		r, e := c.Do(req)
		if e != nil {
			os.Exit(1)
		}
		r.Body.Close()
		if r.StatusCode != 200 {
			os.Exit(1)
		}
		return
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	database := env("DATABASE_URL", "")
	if database == "" {
		log.Fatal("DATABASE_URL is required")
	}
	s, e := store.Open(ctx, database)
	if e != nil {
		log.Fatalf("database startup: %v", e)
	}
	defer s.DB.Close()
	dataDir := env("DATA_DIR", ".local")
	vault, e := security.OpenVault(filepath.Join(dataDir, "master.key"))
	if e != nil {
		log.Fatalf("master key: %v", e)
	}
	opt, e := redis.ParseURL(env("REDIS_URL", "redis://localhost:6379/0"))
	if e != nil {
		log.Fatal(e)
	}
	cache := redis.NewClient(opt)
	defer cache.Close()
	if mode == "otp-rescue" {
		if len(os.Args) != 4 {
			log.Fatal("usage: twstock otp-rescue USERNAME REASON")
		}
		app := &httpapi.Server{S: s, Vault: vault, PublicOrigin: env("PUBLIC_ORIGIN", "")}
		token, expires, err := app.OperatorOTPReset(ctx, os.Args[2], os.Args[3])
		if err != nil {
			log.Fatal(err)
		}
		origin := env("PUBLIC_ORIGIN", "http://localhost:8080")
		json.NewEncoder(os.Stdout).Encode(map[string]any{"url": origin + "/#reset-otp=" + token, "expires_at": expires, "message": "僅限交給該管理者本人；仍需原密碼及重新綁定驗證器"})
		return
	}
	if mode == "r4-import" {
		// Loads the accepted R4 history (2010-01-04..2026-12-04) and the
		// workbook's C/F wording from the user's handoff package, which is not
		// in the repository, then publishes every day's reading.
		if len(os.Args) != 3 {
			log.Fatal("usage: twstock r4-import 暮盤_R4_工程師程式碼.zip")
		}
		f, err := os.Open(os.Args[2])
		if err != nil {
			log.Fatal(err)
		}
		defer f.Close()
		st, err := f.Stat()
		if err != nil {
			log.Fatal(err)
		}
		h, err := r4.ReadHandoff(f, st.Size())
		if err != nil {
			log.Fatal(err)
		}
		n, err := r4.Repo{DB: s.DB}.Import(ctx, h)
		if err != nil {
			log.Fatal(err)
		}
		json.NewEncoder(os.Stdout).Encode(map[string]any{"input_days": len(h.Rows), "published_readings": n, "engine": r4.EngineVersion})
		return
	}
	if mode == "r4-workbook" {
		// Loads the accepted R4 workbook (暮盤_R4_崩盤破底反轉判讀.xlsx) as the
		// template of the R4 Excel export; it is not in the repository.
		if len(os.Args) != 3 {
			log.Fatal("usage: twstock r4-workbook 暮盤_R4_崩盤破底反轉判讀.xlsx")
		}
		b, err := os.ReadFile(os.Args[2])
		if err != nil {
			log.Fatal(err)
		}
		digest, err := r4.Repo{DB: s.DB}.SaveWorkbook(ctx, b)
		if err != nil {
			log.Fatal(err)
		}
		json.NewEncoder(os.Stdout).Encode(map[string]any{"bytes": len(b), "sha256": digest})
		return
	}
	if mode == "r4-market-cap" {
		// Records a listed market cap (NTD 100 million) the TWSE homepage no
		// longer shows, e.g. from its weekly report, for a day still waiting.
		if len(os.Args) != 4 {
			log.Fatal("usage: twstock r4-market-cap YYYY-MM-DD 億元")
		}
		value, err := strconv.ParseFloat(os.Args[3], 64)
		if err != nil || value <= 0 {
			log.Fatal("上市總市值須為正數（億元）")
		}
		if _, err = time.Parse("2006-01-02", os.Args[2]); err != nil {
			log.Fatal("日期格式須為 YYYY-MM-DD")
		}
		saved, err := r4.Repo{DB: s.DB}.SaveMarketCap(ctx, os.Args[2], value, "manual", "", "")
		if err != nil {
			log.Fatal(err)
		}
		if !saved {
			log.Fatal("此日判讀已使用另一個上市總市值，不覆寫")
		}
		json.NewEncoder(os.Stdout).Encode(map[string]any{"date": os.Args[2], "market_cap_yi": value})
		return
	}
	if mode == "repair-evidence" {
		if len(os.Args) != 3 {
			log.Fatal("usage: twstock repair-evidence YYYY-MM-DD")
		}
		w := jobs.Worker{S: s, Redis: cache, Vault: vault}
		count, err := w.RepairStoredEvidence(ctx, os.Args[2])
		if err != nil {
			log.Fatal(err)
		}
		json.NewEncoder(os.Stdout).Encode(map[string]any{"queued_symbols": count, "message": "已核對既存下市與零成交證據，排入自動重算"})
		return
	}
	if mode == "mops-income" || mode == "mops-individual" {
		// Comprehensive income lines from MOPS's IFRS statement pages, one
		// company and quarter at a time, for the Pine financial IDs that the
		// provider's statements lack (research and development expenses).
		// mops-individual asks only for companies without subsidiaries.
		if len(os.Args) != 5 {
			log.Fatal("usage: twstock " + mode + " SYMBOL[,SYMBOL...]|all FROM TO   (quarters as YYYYQn)")
		}
		symbols := strings.Split(os.Args[2], ",")
		if os.Args[2] == "all" {
			rows, err := s.DB.Query(ctx, `SELECT symbol FROM instruments WHERE kind='stock' AND delisted_on IS NULL ORDER BY symbol`)
			if err != nil {
				log.Fatal(err)
			}
			symbols = nil
			for rows.Next() {
				var symbol string
				if err := rows.Scan(&symbol); err != nil {
					log.Fatal(err)
				}
				symbols = append(symbols, symbol)
			}
			rows.Close()
		}
		if err := jobs.ImportMOPSIncome(ctx, s, provider.NewOfficialWithStore(s), symbols, os.Args[3], os.Args[4], mode == "mops-individual", 2*time.Second,
			func(message string) { log.Println(message) }); err != nil {
			log.Fatal(err)
		}
		return
	}
	if mode == "mops-preferred" {
		// The preference share capital of past quarters from the same pages, for
		// the companies named: the nightly import keeps it from now on.
		if len(os.Args) != 5 {
			log.Fatal("usage: twstock mops-preferred SYMBOL[,SYMBOL...] FROM TO   (quarters as YYYYQn)")
		}
		if err := jobs.ImportMOPSPreferred(ctx, s, provider.NewOfficialWithStore(s), strings.Split(os.Args[2], ","), os.Args[3], os.Args[4], 2*time.Second,
			func(message string) { log.Println(message) }); err != nil {
			log.Fatal(err)
		}
		return
	}
	if mode == "mops-function" {
		// The notes of employee benefits, depreciation and amortization by
		// function from the financial report PDFs on the TWSE document server,
		// one company and quarter at a time. Needs poppler's pdftotext.
		if len(os.Args) != 5 {
			log.Fatal("usage: twstock mops-function SYMBOL[,SYMBOL...]|all FROM TO   (quarters as YYYYQn)")
		}
		symbols := strings.Split(os.Args[2], ",")
		if os.Args[2] == "all" {
			rows, err := s.DB.Query(ctx, `SELECT symbol FROM instruments WHERE kind='stock' AND delisted_on IS NULL ORDER BY symbol`)
			if err != nil {
				log.Fatal(err)
			}
			symbols = nil
			for rows.Next() {
				var symbol string
				if err := rows.Scan(&symbol); err != nil {
					log.Fatal(err)
				}
				symbols = append(symbols, symbol)
			}
			rows.Close()
		}
		if err := jobs.ImportMOPSFunctionExpenses(ctx, s, provider.NewOfficialWithStore(s), symbols, os.Args[3], os.Args[4], 2*time.Second,
			func(message string) { log.Println(message) }); err != nil {
			log.Fatal(err)
		}
		return
	}
	if mode == "mops-insiders" {
		// Past months' insider holdings reports from MOPS, one company and
		// month at a time: queued as a job the worker's MOPS lane runs.
		if len(os.Args) != 5 {
			log.Fatal("usage: twstock mops-insiders SYMBOL[,SYMBOL...]|all FROM TO   (months as YYYY-MM)")
		}
		var symbols []string
		if os.Args[2] != "all" {
			symbols = strings.Split(os.Args[2], ",")
		}
		id, err := jobs.QueueInsiderHistory(ctx, s, symbols, os.Args[3], os.Args[4])
		if err != nil {
			log.Fatal(err)
		}
		json.NewEncoder(os.Stdout).Encode(map[string]any{"job_id": id, "message": "已排入董監事持股歷史回補"})
		return
	}
	if mode == "institution-check" {
		// One day of the institutions' figures against the exchanges' reports,
		// zeroing up to MAX_ABSENT stored rows that neither lists: for a day the
		// check job refused whose reports other evidence shows complete.
		if len(os.Args) != 4 {
			log.Fatal("usage: twstock institution-check DATE MAX_ABSENT   (date as YYYY-MM-DD)")
		}
		limit, err := strconv.Atoi(os.Args[3])
		if err != nil {
			log.Fatal("MAX_ABSENT 必須是整數")
		}
		msg, err := jobs.CheckInstitutionDay(ctx, s, os.Args[2], limit)
		if err != nil {
			log.Fatal(err)
		}
		json.NewEncoder(os.Stdout).Encode(map[string]any{"date": os.Args[2], "message": msg})
		return
	}
	if mode == "institution-zeros" {
		// The rows of zeros of the days before the nightly check wrote them,
		// from a file of what both reports say of each day, read again
		// (jobs.VerifyInstitutionZeros).
		if len(os.Args) != 3 {
			log.Fatal("usage: twstock institution-zeros FILE")
		}
		f, err := os.Open(os.Args[2])
		if err != nil {
			log.Fatal(err)
		}
		days, doubtful, filled, err := jobs.ApplyInstitutionZeros(ctx, s, f)
		if err != nil {
			log.Fatal(err)
		}
		json.NewEncoder(os.Stdout).Encode(map[string]any{"days": days, "doubtful_days": doubtful, "rows": filled})
		return
	}
	if mode == "disposition-check" {
		// The dispositions the counting rules give over a range against the
		// exchanges' announcements, with and without leaving out the days an
		// announced disposition used.
		if len(os.Args) != 4 {
			log.Fatal("usage: twstock disposition-check FROM TO   (dates as YYYY-MM-DD)")
		}
		for _, reset := range []bool{true, false} {
			r, err := disposition.Check(ctx, s, os.Args[2], os.Args[3], reset)
			if err != nil {
				log.Fatal(err)
			}
			json.NewEncoder(os.Stdout).Encode(r)
		}
		return
	}
	if mode == "mops-conferences" {
		// Every listed and OTC company's investor conferences from MOPS, one
		// month and market at a time: when each presents its quarterly results.
		if len(os.Args) != 4 {
			log.Fatal("usage: twstock mops-conferences FROM TO   (months as YYYY-MM)")
		}
		if err := jobs.ImportMOPSConferences(ctx, s, provider.NewOfficialWithStore(s), os.Args[2], os.Args[3], 2*time.Second,
			func(message string) { log.Println(message) }); err != nil {
			log.Fatal(err)
		}
		return
	}
	if mode == "repair-main" {
		end := store.TaipeiNow().Format("2006-01-02")
		if len(os.Args) > 2 {
			end = os.Args[2]
		}
		id, err := jobs.QueueMainRepair(ctx, s, end)
		if err != nil {
			log.Fatal(err)
		}
		json.NewEncoder(os.Stdout).Encode(map[string]any{"job_id": id, "message": "主10／主20補抓與自動重算已建立"})
		return
	}
	if mode == "provider-check" || mode == "activate-sponsor" {
		if mode == "activate-sponsor" {
			if _, e = s.DB.Exec(ctx, "UPDATE providers SET paid_enabled=true,realtime_enabled=true,enabled=true WHERE id='finmind' AND encrypted_token<>''"); e != nil {
				log.Fatal(e)
			}
		}
		app := &httpapi.Server{S: s, Vault: vault, Redis: cache}
		result, err := app.VerifyProvider(ctx)
		if err != nil {
			log.Fatal(err)
		}
		json.NewEncoder(os.Stdout).Encode(result)
		if result["sponsor_verified"] != true {
			os.Exit(1)
		}
		return
	}
	if mode == "realtime-once" {
		c := realtime.Collector{S: s, Redis: cache, Vault: vault}
		if e = c.Capture(ctx); e != nil {
			log.Fatal(e)
		}
		fmt.Println("Snapshot saved; inspect /api/v1/realtime/status for source date.")
		return
	}
	if mode == "screening-check" {
		// Only reads: loads real stocks on the last open days up to END both
		// ways, each date alone and as one run of those days, and reports any
		// difference and the time each way took.
		if len(os.Args) != 5 {
			log.Fatal("usage: twstock screening-check END DAYS STOCKS")
		}
		days, err1 := strconv.Atoi(os.Args[3])
		stocks, err2 := strconv.Atoi(os.Args[4])
		if err1 != nil || err2 != nil || days < 1 || stocks < 1 {
			log.Fatal("usage: twstock screening-check END DAYS STOCKS")
		}
		report, err := research.CheckScreenLoader(ctx, s, os.Args[2], days, stocks)
		if err != nil {
			log.Fatal(err)
		}
		json.NewEncoder(os.Stdout).Encode(report)
		if report["mismatches"] != 0 {
			os.Exit(1)
		}
		return
	}
	if mode == "screening-compare" {
		// Only reads: screens a stored run's definition on every day from
		// START to END both ways, each date alone and a stock at a time for
		// all its dates, and reports how many results differ.
		if len(os.Args) != 5 {
			log.Fatal("usage: twstock screening-compare RUN START END")
		}
		run, err := strconv.ParseInt(os.Args[2], 10, 64)
		if err != nil {
			log.Fatal("usage: twstock screening-compare RUN START END")
		}
		started := time.Now()
		report, err := research.CompareScreenRun(ctx, s, run, os.Args[3], os.Args[4], 12, func(done, total int) {
			if done%100 == 0 || done == total {
				log.Printf("已比對 %d／%d 檔（%s）", done, total, time.Since(started).Round(time.Second))
			}
		})
		if err != nil {
			log.Fatal(err)
		}
		report["wall_seconds"] = time.Since(started).Seconds()
		json.NewEncoder(os.Stdout).Encode(report)
		if report["differ"] != 0 {
			os.Exit(1)
		}
		return
	}
	if mode == "compact-screening-sources" {
		// Rewrites the sources of the screening results stored whole as their
		// summary (internal/research/screen_sources.go). With "vacuum" it then
		// rewrites the table to return the space, locking it meanwhile.
		vacuum := len(os.Args) == 3 && os.Args[2] == "vacuum"
		if len(os.Args) > 3 || len(os.Args) == 3 && !vacuum {
			log.Fatal("usage: twstock compact-screening-sources [vacuum]")
		}
		started, days, rows := time.Now(), 0, int64(0)
		err := research.CompactScreeningSources(ctx, s, func(run int64, date string, n int64) {
			days++
			rows += n
			if days%100 == 0 {
				log.Printf("已整理 %d 個選股日、%d 筆結果（%s，目前 %d %s）", days, rows, time.Since(started).Round(time.Second), run, date)
			}
		})
		if err != nil {
			log.Fatal(err)
		}
		log.Printf("整理完成：%d 個選股日、%d 筆結果，%s", days, rows, time.Since(started).Round(time.Second))
		if vacuum {
			started = time.Now()
			if _, err = s.DB.Exec(ctx, `VACUUM (FULL, ANALYZE) screening_results`); err != nil {
				log.Fatal(err)
			}
			log.Printf("已歸還空間，%s", time.Since(started).Round(time.Second))
		}
		return
	}
	if mode == "screening-worker" {
		w := research.ScreenWorker{S: s}
		// The Pine Screener runs the Pine engine's server files from PINE_DIR
		// (or a web build with Pine) in Node (PINE_NODE, default node), with
		// the notifications' file restrictions.
		webDir := env("WEB_DIR", "web/dist")
		dir := env("PINE_DIR", webDir)
		if script := filepath.Join(dir, "pine-screen-host.cjs"); fileExists(script) {
			app := &httpapi.Server{S: s, Redis: cache, Vault: vault, WebDir: webDir, PineDir: dir}
			node := env("PINE_NODE", "node")
			host := &pinescreen.Host{Node: node, Script: script, Args: pinenotify.NodeArgs(ctx, node, dir)}
			defer host.Close()
			w.Pine = pinescreen.Screener{Host: host, Read: app.PineScreenReader()}
		}
		if e = w.Run(ctx); e != nil && ctx.Err() == nil {
			log.Fatal(e)
		}
		return
	}
	if mode == "pine-notify-worker" {
		// The Pine script notifications: after each day's import a member's
		// indicator runs on a stock scope and its texts are mailed. The Pine
		// engine's server files are in PINE_DIR, or in a web build with Pine.
		webDir := env("WEB_DIR", "web/dist")
		dir := env("PINE_DIR", webDir)
		app := &httpapi.Server{S: s, Redis: cache, Vault: vault, WebDir: webDir, PublicOrigin: env("PUBLIC_ORIGIN", "")}
		w := &pinenotify.Worker{S: s, Read: app.PineScreenReader(), Mail: app.PineNotifyMailer()}
		if script := filepath.Join(dir, "pine-screen-host.cjs"); fileExists(script) {
			node := env("PINE_NODE", "node")
			host := func() *pinescreen.Pair { return pinenotify.NewHost(ctx, s, node, dir) }
			if _, hash := pinenotify.FindRust(dir); hash != "" {
				w.Rust = hash
				log.Printf("pine notify: Rust engine %.12s installed", hash)
			}
			parallel, _ := strconv.Atoi(env("PINE_NOTIFY_PARALLEL", "4"))
			for range min(max(parallel, 1), 16) {
				batch := host()
				defer batch.Close()
				w.Batch = append(w.Batch, batch)
			}
			quick := host()
			defer quick.Close()
			w.Quick = quick
			w.Engines = pinenotify.EnginesIn(s, dir)
		} else {
			// The worker stays up: runs fail saying so, and the page can tell the member.
			log.Printf("pine notify: no Pine engine in %s", dir)
		}
		if e = w.Run(ctx); e != nil && ctx.Err() == nil {
			log.Fatal(e)
		}
		return
	}
	if mode == "pine-notify-compare" {
		// Calculates a finished run's stocks again in the Rust Pine engine and
		// compares them with what the JavaScript engine gave. Writes nothing
		// to the database; exits 1 unless every stock is the same.
		//   twstock pine-notify-compare <run id> [-both] [-current] [-stocks <run id>] [-script <file>] [-against <engine>] [-parallel <n>] [<symbol,...>]
		flags := flag.NewFlagSet(mode, flag.ExitOnError)
		both := flags.Bool("both", false, "run the JavaScript engine on every stock too")
		current := flags.Bool("current", false, "the rule's script as it is now, in both engines")
		stocks := flags.Int64("stocks", 0, "use the stocks of this run, in both engines")
		against := flags.String("against", "", "another Rust engine in place of the JavaScript one")
		script := flags.String("script", "", "the script in this file on the run's stocks, in both engines")
		parallel := flags.Int("parallel", 4, "stocks at once")
		if len(os.Args) < 3 {
			log.Fatal("用法：pine-notify-compare <執行編號> [-both] [-current] [-stocks <執行編號>] [-script <腳本檔>] [-against <引擎檔>] [-parallel <檔數>] [代號,...]")
		}
		id, e := strconv.ParseInt(os.Args[2], 10, 64)
		if e != nil {
			log.Fatal(e)
		}
		_ = flags.Parse(os.Args[3:])
		var owner int64
		if e = s.DB.QueryRow(ctx, `SELECT user_id FROM pine_notify_runs WHERE id=$1`, id).Scan(&owner); e != nil {
			log.Fatal(e)
		}
		webDir := env("WEB_DIR", "web/dist")
		app := &httpapi.Server{S: s, Redis: cache, Vault: vault, WebDir: webDir, PublicOrigin: env("PUBLIC_ORIGIN", "")}
		reader, e := app.PineScreenReader()(ctx, owner)
		if e != nil {
			log.Fatal(e)
		}
		c := pinenotify.Comparison{S: s, Read: reader, Node: env("PINE_NODE", "node"), Dir: env("PINE_DIR", webDir), Parallel: min(max(*parallel, 1), 16), Both: *both, Current: *current, StocksOf: *stocks, Against: *against, Out: os.Stdout}
		if *script != "" {
			source, e := os.ReadFile(*script)
			if e != nil {
				log.Fatal(e)
			}
			c.Source = string(source)
		}
		if flags.NArg() > 0 {
			c.Symbols = strings.Split(flags.Arg(0), ",")
		}
		same, e := c.Run(ctx, id)
		if e != nil {
			log.Fatal(e)
		}
		if !same {
			os.Exit(1)
		}
		return
	}
	if mode == "pine-notify-measure" {
		// Times a Pine script notification's calculation on stocks, one at a
		// time and the way the notification runs them, to find where the time
		// goes: each data read's path, size and time, and the engine's own.
		// With a directory, each read's body is kept there to replay the
		// engine alone. Writes nothing to the database.
		//   twstock pine-notify-measure <rule id> <symbol,...> [date] [directory]
		if len(os.Args) < 4 {
			log.Fatal("用法：pine-notify-measure <規則編號> <代號,...> [日期] [資料夾]")
		}
		var source string
		var bars int
		var owner int64
		if e = s.DB.QueryRow(ctx, `SELECT source,bars,user_id FROM pine_notify_rules WHERE id=$1`, os.Args[2]).Scan(&source, &bars, &owner); e != nil {
			log.Fatal(e)
		}
		date := ""
		if len(os.Args) > 4 {
			date = os.Args[4]
		} else if e = s.DB.QueryRow(ctx, `SELECT max(date)::text FROM prices`).Scan(&date); e != nil {
			log.Fatal(e)
		}
		keep := ""
		if len(os.Args) > 5 {
			keep = os.Args[5]
			if e = os.MkdirAll(keep, 0o755); e != nil {
				log.Fatal(e)
			}
		}
		webDir := env("WEB_DIR", "web/dist")
		dir := env("PINE_DIR", webDir)
		node := env("PINE_NODE", "node")
		app := &httpapi.Server{S: s, Redis: cache, Vault: vault, WebDir: webDir, PublicOrigin: env("PUBLIC_ORIGIN", "")}
		reader, err := app.PineScreenReader()(ctx, owner)
		if err != nil {
			log.Fatal(err)
		}
		host := &pinescreen.Host{Node: node, Script: filepath.Join(dir, "pine-screen-host.cjs"), Args: pinenotify.NodeArgs(ctx, node, dir), Limit: 30 * time.Minute}
		defer host.Close()
		for _, symbol := range strings.Split(os.Args[3], ",") {
			type read struct {
				path  string
				bytes int
				took  time.Duration
			}
			reads := []read{}
			timed := func(ctx context.Context, path string) (int, []byte) {
				start := time.Now()
				status, body := reader(ctx, path)
				reads = append(reads, read{path, len(body), time.Since(start)})
				if keep != "" {
					name := filepath.Join(keep, fmt.Sprintf("%s-%03d.json", symbol, len(reads)))
					_ = os.WriteFile(name, body, 0o644)
					_ = os.WriteFile(name+".path", []byte(path), 0o644)
				}
				return status, body
			}
			job := pinescreen.Job{Source: source, Symbol: symbol, Timeframe: pinenotify.Timeframe, Date: date, Bars: bars, Labels: true, Limit: 1800}
			start := time.Now()
			result, err := host.Run(ctx, job, timed)
			wall := time.Since(start)
			var readTook time.Duration
			var readBytes int
			for _, r := range reads {
				readTook += r.took
				readBytes += r.bytes
			}
			fmt.Printf("%s %s：總共 %s，引擎回報 %d 毫秒，讀取 %d 次 %.1f MB 共 %s，錯誤 %v %s\n", symbol, date, wall.Round(time.Millisecond), result.MS,
				len(reads), float64(readBytes)/1e6, readTook.Round(time.Millisecond), err, result.Error)
			for _, r := range reads {
				fmt.Printf("  讀取 %8.1f KB %8s %s\n", float64(r.bytes)/1e3, r.took.Round(time.Millisecond), r.path)
			}
			for _, q := range result.Requests {
				fmt.Printf("  請求 %s %s：%d 根\n", q.Symbol, q.Timeframe, q.Rows)
			}
			// The texts on the last bar, to compare with a notification's own results.
			labels, _ := json.Marshal(result.Labels)
			fmt.Printf("  標記 %s %s\n", symbol, labels)
		}
		return
	}
	if mode == "notify-measure" {
		// Times one whole-market notification scan (收盤價向上穿越布林上軌,
		// 上市＋上櫃) on the latest day's live quotes, twice: reading each
		// stock's rows, then reusing them. Writes and pushes nothing.
		var date string
		if e = s.DB.QueryRow(ctx, `SELECT coalesce(max(trading_date)::text,'') FROM realtime_quotes`).Scan(&date); e != nil || date == "" {
			log.Fatal("沒有即時報價可以量測")
		}
		d := research.ScreenDefinition{Markets: []string{"twse", "tpex"}, Symbols: []string{},
			Condition: research.Condition{Op: "cross_up", Left: research.Operand{Field: "close"}, Right: research.Operand{Field: "boll_upper"}},
			Sort:      research.Operand{Field: "change_rate"}, Descending: true}
		parallel, _ := strconv.Atoi(env("NOTIFY_PARALLEL", "8"))
		took, total, matched, err := notify.Measure(ctx, s, d, date, min(max(parallel, 1), 16))
		if err != nil {
			log.Fatal(err)
		}
		fmt.Printf("%s 範圍 %d 檔，符合 %d 檔；第一次 %s，第二次 %s\n", date, total, matched, took[0].Round(time.Millisecond), took[1].Round(time.Millisecond))
		return
	}
	if mode == "notify-worker" {
		// 通知設定: the members' rules scanned on the live quotes during the
		// session, the new matches pushed to their browsers.
		parallel, _ := strconv.Atoi(env("NOTIFY_PARALLEL", "8"))
		w := &notify.Worker{S: s, Vault: vault, Origin: env("PUBLIC_ORIGIN", ""), Parallel: min(max(parallel, 1), 16),
			Calendar: &marketcalendar.Keeper{S: s, Source: marketcalendar.Source{Store: s}}}
		if e = w.Run(ctx); e != nil && ctx.Err() == nil {
			log.Fatal(e)
		}
		return
	}
	if mode == "backtest-worker" {
		w := research.Worker{S: s}
		if e = w.Run(ctx); e != nil && ctx.Err() == nil {
			log.Fatal(e)
		}
		return
	}
	if mode == "market-worker" || mode == "worker" || mode == "analysis-worker" || mode == "minute-worker" {
		coordinator := jobs.Worker{S: s}
		if err := coordinator.PlanPostclose(ctx, store.TaipeiNow()); err != nil {
			log.Fatal(err)
		}
	}
	if mode == "market-worker" {
		// 盤後總覽's news (user, 2026-12-20), read beside the index and futures.
		go func() {
			if e := (&news.Poller{S: s}).Run(ctx); e != nil && ctx.Err() == nil {
				log.Printf("news: %v", e)
			}
		}()
		w := marketdata.Worker{S: s, Vault: vault}
		if e = w.Run(ctx); e != nil {
			log.Fatal(e)
		}
		return
	}
	if mode == "market-bootstrap" {
		w := marketdata.Worker{S: s, Vault: vault}
		id, e := w.Bootstrap(ctx, time.Now().In(marketdata.Taipei))
		if e != nil {
			log.Fatal(e)
		}
		json.NewEncoder(os.Stdout).Encode(map[string]any{"job_id": id})
		return
	}
	if mode == "market-report" {
		rows, e := (marketdata.Repository{S: s}).Coverage(ctx)
		if e != nil {
			log.Fatal(e)
		}
		json.NewEncoder(os.Stdout).Encode(rows)
		return
	}
	if mode == "worker" || mode == "analysis-worker" || mode == "minute-worker" {
		log.Print("background worker started; timezone=Asia/Taipei")
		concurrency, _ := strconv.Atoi(env("DOWNLOAD_CONCURRENCY", "4"))
		w := jobs.Worker{S: s, Redis: cache, Vault: vault, Bootstrap: env("AUTO_IMPORT", "true") == "true", Concurrency: concurrency, Calculation: mode == "analysis-worker", Minutes: mode == "minute-worker"}
		w.DispositionMail = (&httpapi.Server{S: s, Redis: cache, Vault: vault}).DispositionMailer()
		var lanes sync.WaitGroup
		if mode == "worker" {
			// MOPS and the TWSE document server run beside the FinMind downloads.
			for lane := range jobs.SourceLanes {
				lanes.Add(1)
				go func(lane string) {
					defer lanes.Done()
					source := jobs.Worker{S: s, Redis: cache, Vault: vault, Lane: lane}
					if e := source.Run(ctx); e != nil && ctx.Err() == nil {
						log.Printf("%s lane stopped: %v", lane, e)
					}
				}(lane)
			}
		}
		if e = w.Run(ctx); e != nil && ctx.Err() == nil {
			log.Fatal(e)
		}
		lanes.Wait()
		return
	}
	if mode == "realtime" {
		c := realtime.Collector{S: s, Redis: cache, Vault: vault}
		if e = c.Run(ctx); e != nil && ctx.Err() == nil {
			log.Fatal(e)
		}
		return
	}
	if mode != "api" {
		log.Fatal("usage: twstock [api|worker|healthcheck]")
	}
	app := &httpapi.Server{S: s, Redis: cache, Vault: vault, WebDir: env("WEB_DIR", "web/dist"), PineDir: env("PINE_DIR", ""), PublicOrigin: env("PUBLIC_ORIGIN", "")}
	if extras := env("ADDITIONAL_ORIGINS", ""); extras != "" {
		app.AdditionalOrigins = strings.Split(extras, ",")
	}
	if err := app.ValidateOrigins(); err != nil {
		log.Fatal(err)
	}
	go app.RunAccountMail(ctx)
	go app.KeepDaytrade(ctx)
	server := http.Server{Addr: env("LISTEN_ADDR", ":8080"), Handler: app.Handler(), ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 60 * time.Second, WriteTimeout: 3 * time.Minute, IdleTimeout: 60 * time.Second}
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		server.Shutdown(shutdown)
	}()
	fmt.Println("暮盤 ready at http://localhost:8080")
	if e = server.ListenAndServe(); e != nil && e != http.ErrServerClosed {
		log.Fatal(e)
	}
}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}
