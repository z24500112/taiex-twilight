# 台股 Pine 選股器

本站的 Pine 選股器以 TradingView Pine Screener 為準：用一份自己的 v6 指標，對一個台股範圍逐檔執行，把指標在最後一根 K 棒的輸出列成表格，再以篩選條件挑出股票。最後以同一份腳本、同一份股票清單，在兩邊掃描並逐股逐欄核對。

## 已定案（使用者 2026-12-06）

- 入口放在選股頁的新分頁，沿用現有選股的範圍選擇：上市、上櫃、ETF、自選群組、股本級距、指定代號，另加「台灣 50」，對應 TradingView 的 TW50。
- 資料日沿用本站的分析日，預設為最新交易日。
- 實測與最後的對照使用使用者的 TradingView 帳號執行 Pine Screener，會用掉每月的掃描次數。

## TradingView 的行為

官方說明只寫了部分規則。下列除註明外，都是 12 月 6 日以探針實測的結果：探針存為使用者帳號的私人腳本，對 TW50 的日 K 掃描 50 檔。[探針原始碼](../testdata/pine-tv-taiwan-v6-screener-20261206.pine) · [兩次掃描的結果與記錄](../testdata/pine-tv-taiwan-v6-screener-20261206.json)

- **可選的指標**：指標選單直接列出「My scripts」裡的私人腳本，不必先加到最愛。官方說明只寫最愛，與 2026 年 8 月的版本說明一致。只能用指標，策略與函式庫不行（官方說明）。
- **計算範圍**：每檔只算最近 500 根 K 棒，探針的 `bar_index` 在最後一根是 499。取已收盤的最後一根：週日掃描時是 12 月 4 日週五，`barstate.isconfirmed` 為真。
- **預設欄位**：依原始碼順序，取前 10 個 `display` 含 `display.pine_screener` 的輸出（`display.all` 或 `display.pine_screener`）。`display.data_window`、`display.none`、`display.pane` 的輸出不在預設欄位。
- **其他欄位**：「管理欄位」列出每個 `plot`、`plotshape`、`plotchar`，都可以手動加入，數值不受 `display` 影響。`alertcondition` 不是欄位。
- **數值格式**：預設兩位小數並加千分位，例如 1590 的收盤價是「977.00」，台達電是「1,200.00」，不跟商品的跳動單位。宣告 `precision` 的輸出依宣告位數，例如「8.2333」。`format.volume` 以 K、M 縮寫，最多兩位小數且去掉尾端的 0，數字與單位間有一個空格，例如「21.87 M」「814.08 K」「14.5 M」。`plotshape`、`plotchar` 顯示「1.00」或「0.00」。
- **篩選範本**：依原始碼順序取前 10 個繪圖輸出，不論 `display`；再加前 2 個 `alertcondition`。
- **篩選運算子**：大於、大於等於、小於、小於等於、高於 %、低於 %、穿越、向上穿越、向下穿越、介於、介於外、等於，共 12 種。比較對象可以是固定數值、收盤價、最高價、最低價、開盤價，或任一其他輸出。`alertcondition` 的篩選只有「True」。
- **條件組合**：所有條件都要成立。收盤價大於 500 且紅 K 時，TW50 只剩 1590。
- **重新掃描**：改變篩選條件後顯示「Rescan to update the results」，按下才重算。
- **穿越**：「向上穿越」與 `ta.crossover` 相同，最後一根大於比較對象，且前一根小於或等於它。只碰到、前一根才穿越、前一根是缺值，都不算。「穿越」是向上或向下穿越。（12 月 7 日探針）
- **高於 %、低於 %**：要選一個區間，0–3、0–5、0–10、0–20、0–30 %，或 3、5、10、15、20、30、40、50、60、70、80、90、100、120、150、200、300、500 % 以上；比較對象同上。「高於收盤價 0% 到 3%」的結果包含剛好相等與剛好高 3% 的股票，兩端都算。
- **缺值**：顯示為「—」，任何比較都不成立。
- **腳本錯誤**：該列每欄都是「—」，代號旁有錯誤圖示，提示寫「Error on bar 499: 錯誤訊息」。錯誤的列不受篩選條件影響，一直留在結果裡。
- **參數**：設定視窗只列腳本的 `input`，按「Apply」後要重新掃描才更新。
- **其他官方說明**：週期限 1、5、15、30 分，1、2、4 小時，日、週、月。`input.timeframe`、`input.symbol`、`input.time` 一律用預設值。每份腳本最多 40 個不同的 `request.*`。同一帳號同時只能跑一個掃描。

12 月 7 日的探針：[原始碼](../testdata/pine-tv-taiwan-v6-screener-filters-20261207.pine) · [六次掃描的結果與記錄](../testdata/pine-tv-taiwan-v6-screener-filters-20261207.json)。探針依代號除以 7 的餘數，讓台灣 50 的每檔落在七種情況之一，一個條件掃一次就能看出哪些情況成立。

### 仍待實測

- 交易時段內掃描時，取形成中的 K 棒還是上一根已收盤的 K 棒。
- 逾時與缺資料（例如分鐘 K 不足）時，該列如何顯示。

## 本站設計

1. **介面**：在選股頁新增「Pine 選股器」分頁。從「我的腳本庫」選 v6 指標，選範圍與週期（同 TradingView 的 10 種），參數面板規則同 TradingView。結果表的預設欄位、欄位選單、數值格式、12 種篩選運算子與「全部成立」的組合方式，都照上面的實測結果。
2. **執行**：送出後排進背景工作，沿用現有選股的工作佇列與本機選股服務。每檔取最近 500 根 K 棒與腳本請求的資料，用個股頁同一套凍結版 Pine 引擎在伺服器端執行，顯示進度與完成摘要。
3. **結果**：每檔一列，記錄每個輸出在最後一根的值與前一根的值（給「穿越」類條件用），以及每個 `alertcondition` 是否成立。可排序、匯出 CSV；點代號開個股頁並套用同一份腳本。每位使用者只看得到自己的結果。
4. **資料限制**：日、週、月 K 可以掃全部上市櫃。分鐘 K 有兩種來源：官方分鐘 K 113 檔、從 2026 年 3 月 2 日開始；其餘約 2,700 檔是 2026 年 11 月 5 日起盤中取樣的分鐘 K（每天約 2,730 檔）。一分 K 的 500 根約兩個交易日，取樣資料足夠計算，但與 TradingView 的分鐘 K 可能不同，介面上標明。

## 伺服器端執行（階段 B）

- **建立**：沿用 `POST /api/v1/screening-runs`，選股定義多一段 `pine`：`script_id`、`timeframe`（上述 10 種）、`bars`（固定 500）、`inputs`。範圍欄位與現有選股相同。伺服器把會員腳本庫裡的原始碼複製進這次選股，之後改腳本不影響這次結果。只收 `//@version=6` 的指標；策略與函式庫、區間或多日選股都拒絕。`engine_version` 記為 `pine:` 加 `pine-runtime.js` 的 sha256。
- **執行**：本機選股服務（`screening-worker`）在 Pine 建置（`pine-preview`、`pine-release`）裡找到 `pine-screen-host.cjs` 時，啟動一個 Node 程序，逐檔執行。這支程式（`web/src/pine-screen-host.ts`）用個股頁同一套 `createPineFeed` 與資料請求取最近 500 根 K 棒，交給同一份 `pine-runtime.js` 計算。資料請求由選股服務以選股者的身分，直接呼叫個股頁讀取的同一組 API 路徑回答（`PineScreenReader`），不經過網路與登入。
- **選股器專用的讀值**：`pine-screener-build.ts` 在引擎裡加兩個掛鉤，只回報給選股器，圖表模型不變：每條輸出的 `display` 是否含 `display.pine_screener`，以及每個 `alertcondition()` 在最後兩根 K 棒的真假。TradingView 的 `alertcondition()` 只在即時 K 棒觸發，所以引擎原本不會留下歷史 K 棒的值。
- **結果**：每檔一列存進 `screening_results`。算得出來的是 `matched`，腳本錯誤或查無股票是 `unknown`，錯誤訊息放在 `error`。`payload` 記錄 `ticker`、最後一根的 `time`、`bars`，以及每個輸出的 `title`、`screener`、`precision`、`format`、`value` 與前一根的 `previous`，和每個 `alertcondition` 的 `title`、`value`、`previous`。輸出值取腳本算出的原值，不受 `offset`、`show_last` 影響。
- **進度與權限**：與現有選股相同，可暫停、續跑，結果只有本人看得到。
- **Docker**：執行映像加入 Node，Pine 引擎的伺服器檔放在 `/app/pine`（`PINE_DIR`，由 `web/scripts/pine-server-build.mjs` 產生，與網頁建置模式無關），與 Pine 腳本通知共用。選股服務以 Node 的 permission model 執行，只能讀引擎目錄，也拿不到資料庫位址。
- **測試**：`web/tests/pine-screener.test.mjs` 核對兩個掛鉤；`TestPineScreenerRun`（需 `TEST_DATABASE_URL` 與含兩支程式的 `PINE_SCREEN_DIST`）從儲存腳本、建立選股到讀結果整段跑一次。

## 選股頁（階段 C）

- 「快速選股」頁有「Pine 選股器」分頁（`web/src/components/PineScreener.tsx`）。範圍有台灣 50、上市＋上櫃、上市、上櫃、我的自選股、指定代號；指標從我的腳本庫選（函式庫不列）；週期同 TradingView 的 10 種；分析日期空白為最新交易日。
- 「參數設定」向伺服器讀取腳本的 `input`（顏色除外）。`input.timeframe`、`input.symbol`、`input.time` 與 TradingView 一樣只用預設值。改了指標或參數會提示重新掃描。
- 表格的預設欄位、篩選範本、數值格式、12 種條件與錯誤列都照上面的實測（`web/src/pine-screener.ts`）。`web/tests/pine-screener-filters.test.mjs` 用 12 月 7 日的探針情況重算，篩選結果與 TradingView 的五次掃描逐檔相同。
- 與 TradingView 不同處：改篩選條件立即重算表格，不必重新掃描；掃描只在改了指標、參數、週期、範圍或日期時才需要。結果來自同一批已算好的值，與重新掃描相同。
- 「台灣 50」的成分股暫用 TradingView 在 2026-12-06 的 TW50 清單，富時每季調整成分股後要更新。
- 結果可依任一欄排序（缺值排最後）、匯出 CSV、點代號開個股頁；「之前的掃描」可重開最近 20 次。
- 選股器分頁在所有建置都顯示，包含正式站（使用者 2026-12-07 決定）。掃描與「參數設定」都由伺服器的 Pine 引擎處理：`GET /api/v1/pine-scripts/{id}/inputs` 由 api 容器裡的 Node 編譯腳本並列出 `input`，頁面本身不載入引擎。

## 分階段

| 階段 | 內容 | 狀態 |
|---|---|---|
| A | 在 TradingView 實測文件沒寫的行為 | 12 月 6、7 日完成主要項目，「仍待實測」兩項待補 |
| B | 後端執行器、工作排程與結果資料表 | 12 月 6 日完成執行與儲存；篩選條件與「台灣 50」名單移到 C |
| C | 前端分頁、結果表、篩選、排序與匯出 | 12 月 7 日完成，待部署到本機服務後實測 |
| D | 同一份腳本、同一份清單，兩邊逐股逐欄比對；`display.pine_screener` 一列依此通過 | |
| E | 選股器項目加入相容性清單與發布門檻 | |
