# 暮盤 — 台灣股票盤後研究

台股分析與研究工作台。Go 提供 REST API、排程與資料處理，React / TypeScript 提供介面，PostgreSQL 保存資料與工作進度，Redis 提供快取與限流。

## 啟動

需要 Docker Desktop（Linux containers）。在專案目錄執行：

~~~powershell
.\scripts\start.ps1
~~~

開啟 [http://localhost:8080](http://localhost:8080)。首次開啟自行建立管理者，密碼至少 12 字元。沒有預設帳密。其他使用者可自行註冊，完成 Email 驗證並經管理者審核後登入。所有帳號均須綁定驗證器 App，通過密碼及六位動態碼才能登入；登入有效 7 天。綁定後請保存只顯示一次的 10 組備援碼。操作、管理者協助及主機救援方式見 [會員 OTP 與選單分層](docs/otp-and-navigation.md)。

啟動腳本只在 .env 不存在時產生隨機資料庫密碼。第一次 worker 啟動會自動建立五年匯入工作；重啟會接續原有工作，不重建資料庫。PostgreSQL、Redis 不對外開埠，網站僅綁定 127.0.0.1。

~~~powershell
docker compose ps
docker compose logs --tail 100 worker
.\scripts\stop.ps1
~~~

停止不刪除資料。下次啟動使用同一批 Docker volumes。請勿執行 `docker compose down -v`，除非確實要刪除全部資料與主密鑰。

## 網站功能

- **盤後總覽**：訊號分布、行情／法人／主力進度與標的入口。
- **市場篩選**：日期、規則版本、算法、市場、股票名稱／代號、訊號、方向。
- **個股**：未還原 K 線、MA5／10／20／60／120／240、投信買賣超、SOP 條件與來源、歷史訊號、缺口。支援左右水平捲軸、較早／較近、年月跳轉與回到最新；六條均線可各自切換。資訊列與浮動提示同步顯示日期、開高低收、成交張數、漲跌金額及百分比，點擊 K 棒可固定日期。
- **我的自選**：各使用者獨立保存。
- **個股進階分析**　在「加入自選」左側開啟，貼上 TradingView Pine Script v6 原稿，即可在驗證版使用台股圖表、模擬成交明細與帳號腳本庫。本階段只驗收台股 v6，v1 至 v5 暫緩支援。[相容性清單與發布條件](web/pine-compatibility.md#驗證版與發布門檻) · [本站資料序列](docs/pine-data-import.md)
- **我的任務（一般會員）**：位於「盤後研究」，只讀自己的快速選股與回測進度，提供狀態／類型／關鍵字篩選、分頁、重試倒數及進度明細。一般會員不能暫停、續跑或重試工作，亦不顯示全站排程、補抓、缺漏追蹤、覆蓋或目錄分頁。
- **資料中心（管理者）**：五年匯入、指定區間補抓、官方核對、暫停／續跑／重試與進度報告。背景工作可篩選全部、執行中、等待重試、已暫停、佇列中或已完成；切換篩選回到第一頁，自動更新保留篩選。背景工作先依「執行中 → 等待重試 → 已暫停 → 佇列中 → 已完成」排序再分頁，同狀態由新到舊；完成但有失敗項目歸入已完成，其餘狀態排在後方。每頁預設 10 筆，可選 20／50 筆；每 8 秒更新目前頁面，執行中工作提示跨所有頁面判定。等待重試的工作會顯示下次重試的台北時間與每秒倒數；到期顯示等待執行，已暫停不顯示自動重試倒數。
- **Excel 分析規則**：完整保留既有公式、門檻、規則版本、重算與歷史結果；檔案上傳功能已移除，既有匯入資料仍可查詢。
- **策略研究／回測結果**：獨立保存自訂條件、不可變發布版本、輸入快照、帳本與診斷；原 Excel SOP 不會被覆寫。
- **設定**：FinMind 金鑰、付費主力開關、限流、連線測試與變更密碼。

每日 06:00（台北時間）由下載 worker 自動核對官方掛牌名單，失敗每 30 分鐘重試。新掛牌、下市及轉板依生效日處理，歷史資料保留；首頁顯示最近核對日期與待確認狀態。詳見 [掛牌核對與排程](docs/listing-counts.md)。

## 資料與首次匯入

範圍為上市、上櫃、興櫃股票與 ETF，包含期間內下市櫃標的。首次開始日是台北執行當日回推五年，另取得前 60 個交易日。下午啟動時預設到前一日，21:00 後可更新到當日已發布的交易日。

歷史主要使用 FinMind 個股區間查詢：
- TaiwanStockInfo / TaiwanStockDelisting / TaiwanStockTradingDate
- TaiwanStockPrice
- TaiwanStockInstitutionalInvestorsBuySell
- TaiwanStockShareholding
- TaiwanStockBrokerDailyConcentration（需相應付費權限）

預設匿名免費模式、每小時 250 次，採持久化節流與 Redis 共用額度計數。全市場約數千檔、每檔三類免費資料，因此首次五年下載可能持續數十小時；實際以工作進度為準。關閉瀏覽器不影響工作，電腦與 Docker 必須保持運行。

首次先補最近交易日的官方批次行情，之後繼續歷史。每日 21:00 更新、22:00 重試；啟動時補漏並核對最近五個交易日。上市／上櫃日常行情、法人與股數採 TWSE／TPEx 整批資料；興櫃價量與歷史總發行股數亦以櫃買每日原始表補缺，付費主力使用 FinMind，避免每天逐檔重抓全部市場的免費行情。

來源：
- [FinMind 技術面](https://finmind.github.io/tutor/TaiwanMarket/Technical/)
- [FinMind 籌碼面](https://finmind.github.io/tutor/TaiwanMarket/Chip/)
- [TWSE 個股日成交](https://www.twse.com.tw/zh/trading/historical/stock-day.html)
- [TPEx](https://www.tpex.org.tw/)

FinMind 主力集中度自 2021-06-30 起，須 Sponsor 權限。未設定有效訂閱時不嘗試偽造主力，完整 SOP 可能無法判定。可設定 Token 後建立歷史補抓工作；已移除檔案上傳入口。付費功能未經真實金鑰測試時會在設定頁明示。

「已取得」表示來源回應已下載保存，不表示每一天與每一個欄位都已驗證完整。個股缺口頁以已取得的成交日核對法人、股數及主力。新掛牌前、下市後、停牌與來源缺漏不能一律計成零。

五年查核工具 `scripts/audit-history.sql` 逐股票、逐市場交易日核對正式行情、法人、主力與當時有效股數，輸出缺少日期與交易事件原因。`scripts/audit-period-coverage.sql` 另列週月行情、財報、營收及持股分級的候選缺期；它不把有行情當作法定公告義務，也不假定興櫃公司每季均有報表。`scripts/audit-supplementary-coverage.sql` 列出還原價、估值及其他籌碼的候選缺日，保留交易資格與標的適用性限制；`scripts/audit-price-validity.sql` 分開列出存在資料列但沒有有效收盤價的紀錄。`scripts/report-history.py` 從保存的查核證據產生中文報告與 CSV，不發送上游請求。

2026/11/07 查核另以證交所 61 個月的指數日資料獨立比對交易日曆；並核對櫃買歷年登錄及終止公告，補建原主檔漏列的 27 檔已終止興櫃股票。證據與可重跑的匯入 SQL 保存在 `reports/20261107-missing-emerging-master-*`，只有明確的官方日期才寫入市場有效期間，不以最後一筆行情猜測終止日。

2026/11/07 補缺加入櫃買戰略新板 `psb/stkQuote` 與興櫃 `emerging/des010` 原始日行情，零股成交保留到股；興櫃 `前日均價` 不作開盤。股本分母採 `emerging/dss005` 的總發行股數，不能用可能不含私募的日行情股數取代。來源為零的發行股數僅留原始證據，不當作有效分母。官方未列資料或 `-` 均不推定為零成交。

`014_official_no_trades.sql` 只在原始成交股數、成交金額、成交筆數均明確為零且與正式資料一致時，允許主力零成交推導。它不新增虛構券商分點列；原證據修訂或撤回即撤銷推導並排入重算。官方歷史工作保存逐日檢查點，批次完成後才合併重算受影響股票，Excel 規則與結果保持獨立。

### 價格與單位

- 數量保存為股、金額為新台幣元、比例保存為小數，股票代號保存字串。
- 價格未還原，不以此直接計算回測績效。
- 個股開啟時載入截至分析日期的全部本機歷史，預設顯示約六個月；1M／3M／6M／1Y／5Y 分別對應約 21／63／126／252／1260 根日 K。只繪製可見區間，捲軸與投信圖共用時間軸。左右按鈕移動半個畫面，年月跳轉會固定該月第一個可用交易日，沒有行情時保留原位置。
- MA5／10／20／60／120／240 是完整歷史收盤價的簡單移動平均。計算天數不足或窗口內缺少收盤價時顯示「—」；即使某根 K 棒因缺高低價而無法繪製，仍保留有效收盤價參與均線。均線開關的數值對應目前選取日，顯示中的均線共同決定價格刻度。
- 行情每 30 秒從本機資料庫刷新。歷史瀏覽以日期維持位置；只有停在最右端且沒有固定日期時跟隨新資料。手動平移解除固定，切換股票／分析日期回到最新，切換跨度保留可見區間右端（資料邊界會夾限）。右側 SOP、法人近 5 日與自訂策略共用判定日期。固定 K 棒時採用該棒交易日，解除固定時日 K 採可見區間最後一根，分鐘 K 採圖表所選交易日。頁首分析日期控制歷史資料截止日。
- K 線成交張數以股數除以 1,000，最多顯示三位小數。漲跌幅以來源漲跌價差除以「收盤價減漲跌價差」計算；缺值或比較基準不大於零時顯示「—」，不以相鄰 K 棒的收盤價替代。
- 興櫃沒有開盤價；FinMind 的 open 實際為前日均價，另存 previous_average，圖表畫 HLC。
- 歷史市場依 FinMind 轉板紀錄保存有效區間。沒有可靠的最初掛牌日期時保留未知，不用現在市場類別硬改已知歷史期間。
- 發行股數採日期當時或之前最近一次有效紀錄，不使用未來股數。
- 官方資料與既有 FinMind 資料有差異時保存原始資料並記錄差異；歷史 canonical 資料優先保留 FinMind。官方建立的紀錄可接受同來源後續修訂。

## SOP

第一版依提供的 Excel **實際公式**，不是旁邊文字敘述。公式與原始資料的異常不會被默默修正。

E = 5 日投信淨買超 / 當日有效發行股數  
F = 3 日投信淨買超合計 / 3 日成交股數合計  
G = 5 日主力淨買超 / 當日有效發行股數

依序判定：
1. 續抱：E 小於昨日 E，F ≥ 10%。
2. 閃電發動點：E ≥ 1%、F ≥ 10%、G ≥ 1%。
3. 主力斜率改善：G 連三日嚴格增加，且 G ≥ 1%。
4. 籌碼轉空：F < 0 且 G < 0。
5. 資料足夠但未符合以上條件：無訊號。

短線方向的新版規則使用個股主力副圖預設顯示的張數。主1、主5、主10、主20各自使用截至判定日的區間。每個分點每天的買進、賣出股數分別取整張，再按區間淨額重新排名，合計買超與賣超各前 15 名的帶正負號淨張數。任何必要區間缺少完整分點日明細時，方向顯示「資料不足」。

方向條件如下。
- A：主1 > 主5 > 主10 > 主20。
- B：主買天 > 0 或投買天 > 0。
- C：投信當日淨買超占成交量比例達所選版本門檻（預設 2%）或恰好等於 0。
- D：主1 < 主5 < 主10 < 主20。
- 偏多 = A 且 B 且 C；偏空 = 非 A 且非 B 且非 C 且 D。

舊版方向規則的主 N 使用每日前 15 大買超分點合計減去前 15 大賣超分點合計，再以 N 日淨額合計除以同期成交量合計。歷史規則和 Excel 匯入資料保留原比例口徑。

市場篩選表的「%短線方向」欄一律用這個比例口徑套同樣的 A～D 條件，不需要分點明細。個股頁右欄「策略」分頁的分析下方以分頁切換「短線方向」與「%短線方向」，各自顯示判定、主1～主20 與 A～D 條件，結果與市場篩選表同日、同規則的兩欄相同；最後選的分頁會記住。

### 外投本比與全市場排名

外投本比 = 外資（含外資自營）與投信近 N 個市場交易日的買超張數合計 ÷ 發行張數，N 為 1、5、10、20。每日買進、賣出各自捨去不足一張後相減（與圖表整張口徑相同），分母用截止日有效的發行股數。例：股本 10 億元（100,000 張）的公司，當日外資買超 1,500 張、投信買超 500 張，1 日外投本比 = 2,000 ÷ 100,000 = 2.00%。

- 排名範圍是當日有行情的全部上市、上櫃股票（不含 ETF 與興櫃），由大到小，第 1 名占股本最高；法人已公布而該股當日沒有法人買賣時以 0 計。
- 每個市場交易日算一次並存入 `foreign_trust_ranks`，自 2021-08-02 起；期間內任何一天缺少上市或上櫃的法人資料時，該期間不顯示數值。盤後資料到齊或更正後由背景工作重算受影響的日期。
- 市場篩選表以「籌碼欄位｜外投本比」分頁切換欄位；外投本比分頁顯示 1、5、10、20 日四欄（比例與名次），四欄都可排序，切到這個分頁時預設依 1 日由大到小。匯出檔包含四個比例與四個名次。
- 快速選股有四個一鍵條件「1／5／10／20 日外投本比前 15」，會加入「N 日外投本比全市場排名 ≤ 15」並把預設排序改為該期間的外投本比由大到小；名次可在條件裡改成 100 等其他數字，也可與其他條件合併、用於策略研究（ETF 不適用）。

缺資料、尚未具備計算期間與無訊號分開保存；缺漏的交易日不跳過、不補零。ETF 不套用公司股本 SOP。歷史結果是使用目前保存的來源修訂與指定規則重建，不保證為當年即時發布快照。

## 既有 Excel 分析保留

「Excel 分析規則」獨立保留原判斷優先序、六個可調門檻、規則版本與重算。
盤後總覽、市場篩選、個股研究均可選擇 Excel 原始指標；原始 Excel 值與 FinMind 算法各自保存。
移除的是新的 Excel／CSV 上傳與提交 API，不刪除舊的輸入表、指標或分析結果。
新策略儲存在 strategies / strategy_versions，回測結果儲存在 backtests，與原 rules 表分開。


## 備份、報告與還原

~~~powershell
.\scripts\backup.ps1
.\scripts\report.ps1
~~~

備份包含 PostgreSQL dump、master.key 與 .env，三者需一起保留。金鑰檔是用來解密 FinMind Token 的必要檔案，備份不應提交 Git 或分享。

報告輸出至 `reports/initial-import.json`，包含產生時間、工作進度、實際資料筆數、來源覆蓋與缺口。工作尚未結束時明確記錄為進行中。

還原至本機既有專案會覆寫資料，先另做備份。將備份目錄路徑交給還原腳本：

~~~powershell
.\scripts\restore.ps1 -BackupPath '.\backups\YYYYMMDD-HHMMSS' -ReplaceExisting
~~~

## 測試與開發

Go 1.27.3、Node.js 22.12 以上。專案與 Docker 建置固定使用 Go 1.27.3；本機啟用 Go 自動工具鏈時會依 `go.mod` 下載所需版本。

~~~powershell
go test ./...
go vet ./...
npm.cmd --prefix web ci
npm.cmd --prefix web run build
npm.cmd --prefix web test
docker compose --profile test run --build --rm test
~~~

整合測試自建隨機 PostgreSQL schema，測試後只移除自己的 schema。測試涵蓋：
- Excel 有效資料的名單訊號及 102 筆方向對照（8 偏多、6 偏空）。
- 邊界、優先順序、缺值、歷史股數、加權比例及興櫃 HLC。
- API 的登入、CSRF、跨站拒絕、規則工作、金鑰遮罩與密碼更換失效。
- 原始資料修訂留存、相同資料重跑不重複、官方同名分組欄位、每日批次流程。
- FinMind 金鑰／訂閱／限流錯誤，以本機 HTTP fixtures 驗證。

測試用原始工作簿在 `testdata/sop.xlsx`。Excelize 固定至官方安全修正 commit；不要只降回 2.11.0。

## API

所有業務端點需經 OTP 驗證的 Session Cookie。修改操作需 `X-CSRF-Token`；登入及建立帳號先回傳 HTTP 202 與受限挑戰 CSRF，完成 OTP 才核發正式 Session 與正式 CSRF。JSON 端點需 Content-Type: application/json。完整路由在 `internal/httpapi/server.go`。

| 路由 | 功能 |
|---|---|
| GET auth/status、POST auth/setup/login/logout/password、GET auth/me | 帳號與登入 |
| /auth/otp、POST admin/users/{id}/otp-reset-link | 驗證器綁定、兩步驟登入、備援碼及受控重設（詳見 docs/otp-and-navigation.md） |
| GET overview、instruments、instruments/{symbol} | 市場與標的 |
| GET prices/{symbol}、signals/{symbol} | 行情、分析歷史及依據 |
| GET watchlists、PUT/DELETE watchlists/{symbol} | 自選股 |
| GET/POST rules | 規則版本與背景重算 |
| GET providers、PUT providers/finmind、POST providers/finmind/test | API 設定與測試 |
| GET/POST jobs、GET jobs/{id}、POST jobs/{id}/control | 一般會員唯讀自己的選股／回測；建立資料工作及 pause/resume/retry 僅限管理者 |
| GET coverage、coverage/{symbol} | 區間覆蓋與個股缺日 |
| /rule-fields、/strategies、/backtests、/preferences/workbench、/jobs/schedules | 自訂策略、回測與工作台（詳見 docs/research-api.md） |

共同前綴 `/api/v1`。市場查詢接受 date、profile=finmind/excel、rule_id、q、market、signal、direction、watch、page、page_size。背景工作回傳 202 與 job_id。

GET `/api/v1/prices/{symbol}?history=all&end=YYYY-MM-DD` 回傳截至分析日期的全部已匯入行情，不套用一般區間查詢的 6,000 筆上限。回傳 items、basis、history、available_from、available_to、total；空資料的日期範圍為 null。全歷史模式不接受 start。全歷史與一般區間使用獨立快取鍵。

GET `/api/v1/jobs` 接受 state、page、page_size（預設 1、10，最多 100 筆），回傳 items、total、page、page_size、total_pages、state、active_job、server_time。state 可省略或為 running/waiting/paused/queued/completed，completed 包含 completed_with_errors；不支援的狀態回傳 400。總筆數與頁數依篩選結果計算，active_job 代表目前會員有權查看的活動工作，不受目前頁碼與篩選限制；一般會員僅限自己的選股與回測，管理者包含全站資料工作與自己的研究工作。超出頁數時返回最後一頁；空清單為第 1 頁、共 0 筆。

資料表與 migration 位於 `internal/store/migrations`。Redis 遺失快取不影響 PostgreSQL 資料、登入或工作檢查點。


## Sponsor 即時看盤與擴充資料

目前提供 57 種台股與 ETF 資料集。正式介接依 FinMind 官方目錄白名單執行，包含行情估值、法人與主力、信用交易、財務營收、股利事件、券商分點、ETF 持股與產業新聞。實際可用性及來源起始日可在「資料中心 → 資料目錄」查看。原始欄位保留官方單位，個股資料頁列出欄位定義；標準行情、報價及分鐘 K 的成交量統一為股，畫面換算為張。

1. 在「設定」保存 Token，勾選 Sponsor 及背景即時收集，再按「測試已保存的連線」。驗證成功會自動建立一次五年擴充資料工作；重複測試不會重複建立。
2. 「即時看盤」查看加權／櫃買、個股報價與排行。「市場熱力圖」依產業分組，可選成交金額或最新已公布市值、上市／上櫃／ETF、自選股、產業前五名；點股票開啟個股。
3. 個股提供分時及 1／5／10／15／30／60 分鐘 K，含 MA5／10／20／60／120／240、時間捲軸、歷史日期、鍵盤選取及點擊固定。分鐘漲跌以相對前根收盤計算；報價漲跌採來源欄位。
4. 「個股完整資料」依分類查詢日期範圍、圖表、完整欄位與分頁。券商明細／指定分點／逐筆／分鐘／新聞按需下載，每次最多 31 天；一般資料以全市場批次及個股區間補近五年。

`docker compose up -d --build` 會一併啟動獨立 `realtime` 服務。交易日 09:00–15:05 依各市場時段約每 10 秒共用一次行情快照；多個頁面不增加上游請求。服務未運行時不會產生採樣，重啟後不假造缺失資料。採樣保存 90 個日曆天，官方分鐘及一般歷史資料持續保存，Redis 原始快照最多保留 10 分鐘且有容量上限。各服務共用 PostgreSQL 額度計數，Sponsor 驗證後預設每小時 5,400 次，其中保留 600 次供即時及檢查使用。

盤中 K 高低價來自實際採樣價，量為累積量差額估算，可能遺漏採樣間成交；斷線缺段不填零。16:00 起自選及當日查看過的個股排入官方分鐘校正，未發布則重試。官方資料依日選用，不混入採樣填補；盤後定價交易另列。當日日 K 暫存不寫入正式日行情或 SOP。興櫃日線仍採 HLC，前日均價不當成開盤價。

財報期末日不等於公告日；FinMind 月營收 `create_time` 是入庫時間，不是公司公告時間。未知公告時間不推定。現金流量表為年初累計、損益表依官方單季定義，ETF 不適用的公司財務資料不填零。主力 SOP 仍使用前 15 大買賣超分點股數及當時有效發行股數，與 Excel 模式分開保存。

官方資料：[方案](https://finmind.github.io/Pricing/)、[API 完整規格](https://finmind.github.io/llms-full.txt)、[即時行情](https://finmind.github.io/tutor/TaiwanMarket/RealTime/)、[熱力圖範例](https://finmind.github.io/tutor/analysis/SnapshotTreemap/)。官方會員資料提醒顯示於設定頁；整日全市場明細檔與財報 PDF 屬 Sponsor Pro，不在本版範圍。

新增 API 合約為 `docs/sponsor.openapi.json`：`datasets`、`instruments/{symbol}/datasets`、`stock-data/{symbol}/{dataset}`、`realtime/quotes`、`realtime/intraday/{symbol}`、`realtime/candles/{symbol}`、`realtime/heatmap`、`realtime/status`；背景下載沿用 `POST jobs` 的 `kind=datasets`。所有端點沿用登入與 CSRF。

管理者亦可在本機容器執行 `docker compose exec -T api /app/twstock provider-check` 重新驗證已保存的 Token；`realtime-once` 可手動取得一次真實快照（含非交易時段），不會更改使用者密碼或印出 Token。正式環境不設定測試用來源覆寫。Postman 合約與錯誤回應 fixtures 留在 `postman/` 供離線回歸，平時不啟動模擬服務。

此次更新前備份位於 `backups/20261104-194730/`；migration `002_sponsor.sql` 以新增表及欄位保存擴充資料。執行 `./scripts/report.ps1 -OutputPath ./reports/sponsor-import.json` 可產生包含實測能力、各資料集筆數及背景工作進度的最新報告。網站啟用不表示五年歷史已下載齊全，請以報告及資料中心的缺口為準。

### 主10／主20補齊及自動重算

`003_analysis_refresh.sql` 將正式日行情、法人、發行股數與主力每日資料的異動，和待重算紀錄放在同一筆 PostgreSQL 交易內。worker 每 15 秒檢查佇列、合併同股票的異動，建立可暫停／續跑的「重新分析」工作，每批最多 250 檔。各股從最早受影響日期重算到最新已入庫日期，因此補進較早資料也會更新後續主10、主20與其他 SOP 指標。工作完成後刷新查詢快取；程式重啟、來源重試、Redis 重啟不會遺失待辦。Excel 原始指標模式與盤中快照不會被此流程覆蓋。

補齊目前最新日期的 20 個交易日窗口：

~~~powershell
docker compose exec -T api /app/twstock repair-main 2026-11-04
./scripts/report-main.ps1 -Date 2026-11-04
~~~

省略 `repair-main` 日期時採台北當日，並定位至已知最近交易日。工具保留五年匯入，只優先補行情與主力缺口；已具完整主力窗口的股票不重複下載，ETF 不套用公司 SOP。新掛牌、停牌或來源缺日維持缺漏，不能為了得到主20而補零。報告 `reports/main-indicators.json` 列出可計算數、已更新數及每股缺口，並將未完成重算與來源不足分開。正常資料更新會自動觸發重算，不需每日手動執行這個工具。

### 零成交與交易狀態查核

`004_confirmed_no_trades.sql` 新增 `effective_broker_daily` 檢視表。只有 FinMind 原始行情明確回傳同股票、同日期的 `Trading_Volume`、`Trading_money`、`Trading_turnover` 三者皆為 0，且整理後股數與金額也為 0 時，才推導當日主力淨買超為 0。這不會新增假的 `broker_daily` 來源紀錄；沒有行情或欄位缺漏仍為未知。正式主力資料優先，來源修訂會撤回不再成立的推導並自動重算。個股 SOP 顯示確認日期與 `finmind-15-v2-confirmed-no-trades` 算法版本。

`GET /api/v1/coverage/{symbol}` 使用相同計算依據；回應每筆新增 `confirmed_no_trades`，`missing` 不再將上述已確認日期列為主力缺口。此 API 僅核對已取得的行情日，最多列最近 200 筆缺口，不代表停牌或尚未下載的日期已驗證。

FinMind 終止交易資料更新現有股票時不再受五年下載起點限制；同代號若有終止日期之後的實際成交，則保留轉板／重新掛牌狀態。未知的五年前舊股票不會因此加入名單。查核既有原始資料與排入重算可使用：

~~~powershell
docker compose exec -T api /app/twstock repair-evidence 2026-11-04
./scripts/report-main.ps1 -Date 2026-11-04
~~~

2026-11-04 的 325 檔缺口已存為 `reports/main-gap-resolution-20261104.html`（可搜尋逐檔原因）與同名 JSON。結果為 156 檔確認零成交並重算、135 檔已終止交易、16 檔新掛牌、18 檔窗口包含停止交易。主20可計算數由 2,162 增至 2,318 檔；其餘 34 檔保留缺口。此結果不表示其他 SOP 欄位或五年歷史全部齊全。

本次額外核對的櫃買中心掛牌／終止公告保存在 `reports/main-lifecycle-evidence.json`，已依證據更新交易狀態。`scripts/apply-lifecycle-evidence.ps1` 是此批查核的可重現修復腳本，未加 `-Apply` 時僅產生證據檔。`python scripts/report-main-gaps.py` 從保存的前後快照及官方證據重新產生報告，不呼叫上游服務或修改資料庫。更新前備份位於 `backups/20261105-022143/`。

## 缺漏追蹤與圖表指標

資料中心的「主10／主20缺漏追蹤」預設最新正式資料日，可依股票、市場與分類篩選、分頁。已補齊僅計曾有缺口且重算完成的股票，不代表所有五年資料齊全。選歷史日期後，若尚無版本，可按「重新查核」。點股票會帶入查核日期並開啟「資料缺口」，查看缺日、確認零成交、原始325檔紀錄、官方事件與歷次修復。

`005_quality_indicators.sql` 保存事件、案件、查核版本及使用者圖表偏好。首次部署會冪等匯入 2026/11/04 的325檔查核資料（原始156已修復、135終止、16新掛牌、18停牌）。worker在資料異動、零成交證據撤回及重算完成後查核；每日最新正式日期及22:00再查核官方來源。來源更新失敗保留證據並顯示錯誤。FinMind的暫停交易日期依官方`date`欄位解讀；有實際後續成交的轉板股票不直接判為已終止交易。

`006_quality_first_gap.sql` 校正自動案件的首次缺口日期。首次缺口前的健康交易日不列為「已補齊」；原查核紀錄保留，清單及修復歷程只顯示案件開始後的版本。

個股「法人近5日」以右側判定日期為止的五個交易日計算，外資包含外資自營，張數以淨股數÷1000，比例以判定日有效股數為分母。缺日、缺歷史股數顯示缺漏，ETF股本比例不適用。FinMind投信比例整合原E卡片；Excel來源獨立保留，SOP規則未變更。

日K及六種分鐘K新增布林20/2、帶寬壓縮（最近120個有效帶寬值的20百分位、向上取整順位、含當根）、KD9/3/3與MACD12/26/9。KD從50遞迴平滑；EMA以SMA初始化；OSC=DIF－訊號線，不乘2。價格主圖與副圖同步選取、固定及捲動，參數與顯示開關依使用者／週期儲存，提供恢復預設。先用完整已載入資料計算；未確認缺段重新暖機，已確認零成交不作0元K棒。正常休市可以沿用前交易日，未觀測交易日與截斷時段會中斷暖機，盤後交易另算。暖機資料不足顯示「—」，預設壓縮至少需139根有效價格。

個股外資、投信、主力副圖提供近 1／5／10／20／30 個交易日數值卡，包含游標或釘選日，顯示淨買賣超、截止日股本比例及缺漏狀態。30 日沿用各副圖的原始股數／每日整張設定；主力支援每日排名累加與區間重新排名，後者可展開 30 日前 15 名證據。`GET /api/v1/indicators/{symbol}/history` 各期間陣列新增 `period:30`；`GET /api/v1/indicators/{symbol}/broker/ranking?period=30` 支援相同期間。快速選股與策略研究條件、排序亦提供近 30 個交易日買賣超與占股本比例，沿用精算／整張及主力算法的獨立欄位；占股本使用截止日有效發行股數，ETF 不適用，缺漏或不足 30 個交易日維持未知。既有 1／5／10／20 日條件結果不變。

KD 副圖同時繪製 K（金色）、D（藍色）、RSV（紫色），標題、游標提示與摘要同步顯示。RSV 使用目前 KD 期數（預設 9 根）及含當根的最高／最低價，公式為 `(收盤－區間最低)／(區間最高－區間最低)×100`；高低相同採 50。日 K 與分鐘 K 共用此行為，RSV 跟隨 KD 開關，缺值斷線並沿用暖機規則。

主1／主5／主10／主20可滑鼠移入、鍵盤聚焦或觸控點選查看完整名稱與來源算法。新增API及缺段欄位同步記錄在`docs/sponsor.openapi.json`。技術公式測試位於`web/tests/technical.test.mjs`，缺漏與法人API測試位於`internal/httpapi/quality_test.go`，沿用隔離PostgreSQL schema執行。部署前備份：`backups/20261105-214209/`。

公式參考：[布林官方規則](https://www.bollingerbands.com/bollinger-band-rules)、[MACD定義](https://www.tradingview.com/support/solutions/43000502344-moving-average-convergence-divergence-macd-indicator/)。120根／20百分位屬本網站壓縮規則。

官方分鐘資料中，上市／上櫃13:25至13:30集合競價（官方延緩收盤成交在13:33時延長）不產生中間成交K棒。彙整與暖機排除這個已知時段，仍保留缺口、成交量及實際收盤棒；13:24以前缺段或採樣中斷不因此豁免。依據[證交所交易制度](https://www.twse.com.tw/zh/products/system/trading.html)。

## 策略研究與回測工作程序

Docker Compose 的 `backtest` 服務獨立處理回測，單工作執行，逐股保存輸入、逐交易日保存帳本與檢查點。
重啟不重複記帳；完成的回測不能原地重跑，須另建新執行，以免來源修訂覆寫舊結果。
前端提供當沖／短線／波段條件編輯、資料檢查、發布版本、工作進度、交易／診斷、淨值、比較與 CSV 匯出。
資料中心預設排程任務；品質、覆蓋與目錄另列分頁。

正式回測依資料證據限制：ETF 稅別須有生效期間證據；公告時間不明的財報與營收不能拿入庫日代替。
企業事件需完整查詢；減資、配股、分割若缺正式換股比例／支付或零股處理證據，停止並列為未完整。
預檢僅評估本機下載覆蓋；逐根資料仍會再驗證，未知條件或行情缺段不會被當作成功的零交易回測。
原樣保留研究資料；尚缺證據的欄位會阻塞正式回測，不以猜測值補齊。

回測合約：`docs/research-api.md`；完整 API 清單：`docs/sponsor.openapi.json`。


## Pine 腳本通知

左側選單「Pine 腳本通知」讓會員把一份 Pine Script v6 指標、一個股票範圍和要留意的標記文字存成通知。
每個交易日盤後資料匯入後，Docker Compose 的 `pine` 服務用日 K 逐檔執行腳本，把最新一根 K 棒上出現這些文字的股票整理成 Excel，寄到會員已驗證的 Email。
儲存腳本時會先剖析它可能畫在 K 線上的文字供勾選；也可以抽樣試跑或立即執行整個範圍。
設計、限制與測試方式見 [web/pine-notify.md](web/pine-notify.md)。

## 會員、權限與中文資料（2026-11-06）

- 註冊需帳號、顯示名稱、Email、密碼與確認密碼；先完成信箱驗證，再由管理者於「管理與設定 → 會員管理」核准。帳號不分大小寫，密碼沿用至少 12 字元要求。核准後須完成 OTP 綁定才能進入工作台。
- 角色為管理者、一般會員；狀態為待審核、啟用、已拒絕、已停權。管理異動需原因並記錄操作者、時間。最後一位啟用管理者不能被降級或停權。
- migration `009_membership.sql` 保留既有帳號密碼與所有研究資料，既有帳號升級為啟用管理者；新申請預設為待審核一般會員。
- 登入頁「忘記密碼」接受帳號或 Email，寄送 30 分鐘一次性連結到已驗證信箱；未提供或未驗證信箱者仍可由管理者協助。憑證僅存雜湊，網址片段不進入 HTTP 請求日誌。重設撤銷所有 Session，保留 OTP 與會員審核狀態。詳見 [雙入口與密碼救援](docs/password-recovery.md)。
- 一般會員不能存取來源設定或會員管理，不能新增全站補抓、重算、查核及 Excel 規則。只看自己的研究工作與結果；共用行情、規則與資料完整性可讀取。
- 分鐘自動補抓、盤後校正的自選來源、回測 `fill_missing` 及背景補抓建立均檢查管理者權限。會員操作只使用已保存資料，不因缺漏自動下載。
- `PUBLIC_ORIGIN` 指定正式網址供郵件與管理者救援連結使用；`ADDITIONAL_ORIGINS` 可明確加入其他入口（逗號分隔）。Host 需列於設定，修改請求的 Origin 必須符合目前入口，允許的入口之間也不能跨站提交。Session、OTP、Email 挑戰使用同入口 Cookie，HTTPS 加上 Secure。不信任任意轉送標頭；Docker 仍綁定 127.0.0.1，不變更防火牆。
- `/datasets` 新增 `display.fields`，包含中文欄名、說明、型別、單位與類別對照。使用資料集＋欄位＋原值區分；原始 API、來源資料、算法識別碼與歷史結果不改寫。
- 57 種資料集、429 個欄位已核對官方規格。已匯入樣本盤點見 `reports/2026-11-06-chinese-data-audit.json`；其中融資融券複合註記 `11 C` 未取得足夠官方定義，顯示「資料定義待確認」，不猜測。
- 財報優先使用每筆中文原始科目；占比欄位保留百分點、每股盈餘保留元／股，其他金額使用元。清單與巢狀資料以中文結構顯示；原始診斷僅於管理者設定提供。
- 來源文件依據：[籌碼](https://finmind.github.io/tutor/TaiwanMarket/Chip/)、[基本面](https://finmind.github.io/tutor/TaiwanMarket/Fundamental/)、[技術面](https://finmind.github.io/tutor/TaiwanMarket/Technical/)、[其他](https://finmind.github.io/tutor/TaiwanMarket/Others/)。來源品牌只保留於設定；此顯示調整不改變[資料授權要求](https://finmind.github.io/CommercialUse/)。
- 新會員 API、管理與重設 API 合約：`docs/sponsor.openapi.json`。會員整合測試在獨立 PostgreSQL schema 驗證，不建立正式測試會員。

## 會員聯絡信箱（2026-11-07）

- 新會員註冊必填 Email，前後端檢查格式與長度，去除首尾空白並將網域轉小寫。
- 新註冊會員須先驗證 Email，再由管理者核准。登入接受帳號或 Email，兩者均需密碼及 OTP；已驗證信箱可接收一次性密碼重設連結，但不能解除 OTP。
- 管理者可在會員管理查看及搜尋 Email；本人可經 `/auth/me` 取得，其他會員不得讀取。
- migration `011_member_email.sql` 讓既有會員保留空值，畫面顯示「未提供」，不強制登出或修改原帳號。

- migration `012_email_verification.sql` 新增信箱唯一索引、驗證挑戰與加密 SMTP 設定；既有帳號保留登入資格，不虛構信箱已驗證。設定與驗收方式見 [註冊信箱驗證](docs/email-verification.md)。


## 每日並行更新與批次自選股（2026-11-09）

- `worker` 為單一下載協調者，`DOWNLOAD_CONCURRENCY` 預設4、最大8；`analysis` 服務使用 `analysis-worker`，單工作執行重算與查核。即時、選股、回測維持獨立。
- 盤後各資料集依發布時刻優先派工。空檔可繼續執行其他已到期的工作。計算服務約每 15 秒檢查資料異動，優先逐檔發布最新交易日可判定的指標，再重算歷史區間。晚到資料會觸發重算。已知來源缺項保留原工作與嘗試紀錄，依序在 30 分鐘、1 小時、每日及每週核對。
- 來源整批請求減少逐股行情/法人/股數下載；主力維持逐股查詢。擴充每日更新排除已由核心負責的資料集。共享額度保留600次即時用途；官方來源按網域序列執行並保留兩秒間隔。
- migration `016_parallel_pipeline.sql` 新增工作階段、相依、項目租約與處理統計，接續既有下載檢查點。部署前停止舊下載worker，再執行migration；不可讓舊worker與新工作池同時執行。停機恢復僅回收失效租約，舊領取憑證不得保存資料。
- 資料中心顯示最近三次每日流程。已處理比例和無資料/失敗數分開呈現，並不宣稱所有交易日期完整。管理者仍可暫停、續跑與查看關聯工作；會員只看自己的研究任務。
- 自選股「批次加入」接受單欄代碼/名稱、Excel的代碼與名稱兩欄或逗號清單。更多欄位需指定欄位；最多1000列、100KB。保留前導零，重複名稱或衝突需手動選擇；只加入已勾選項目，未確認項目可略過。預覽不寫入、確認以會員唯一鍵去重，不新增下載工作。
- API合約：`POST /watchlists/import/preview`、`POST /watchlists/import`，以及擴充 `/jobs` 與工作明細。詳見 `docs/sponsor.openapi.json`。
- `minute` 使用獨立 `minute-worker`，單項執行純分鐘資料工作，共用來源額度；一般下載及計算服務不會領取它的工作。已建立的混合資料集工作仍由一般下載協調者接續。

## 指數／期貨

加權、櫃買與臺指期（日夜盤、近月及指定月份）已加入獨立看盤入口。資料單位、排程、首輪匯入及 API 請見 [指數期貨操作說明](docs/market-data.md)。
