# Pine 進階分析相容性驗證

在個股工作台從「加入自選」左側開啟「進階分析」，貼上含 `//@version=6` 的 TradingView 原始碼後按「套用到圖表」，或按「儲存腳本」存入個人帳號。圖表與腳本沿用選取的股票及分析日。切換套用位置可疊加指標。圖上的模擬成交與明細來自同一次運算。

**本階段只支援台灣股票的 Pine Script v6。** 指標、策略、函式庫及資料請求均使用原稿。v1 至 v5 暫緩支援，省略版本宣告的腳本依 Pine 規則屬於 v1。個人腳本庫可保存舊版原稿。`import 作者/名稱/版本` 的尾碼指定函式庫的發行版本，例如 v6 腳本仍可匯入 `作者/名稱/1`。數值驗收使用本站收錄的台股行情、財報與公司事件。對 GDP 等未收錄數列，驗收 v6 的缺值或錯誤處理。

上市股票可在「Pine 主圖代號」選擇與 TradingView 圖表相同的識別字，例如 `TWSE:2330` 或 `TWSE_DLY:2330`。兩者都讀取本站台積電行情。主圖的 `syminfo.tickerid` 及請求能否共用主圖的計算期間，會隨所選代號變動。`TWSE_DLY:2330` 也可原樣用於行情、財報、股利、拆股與實際盈餘請求。

## 驗證版與發布門檻

台股 v6 的逐項清單與正式建置使用同一個範圍。每項須在 TradingView Pine Editor 執行原稿，再以本站相同輸入逐棒重播。下列跨版本紀錄保留各次原生匯出，v1 至 v5 的結果只供查閱。

**明列待驗證（2026-12-06 決定）：** 本站沒有可與 TradingView 逐項對照的資料時，該列寫入 `web/pine-release-pending.json`，每筆記下版本、類別、名稱與原因，不再擋住 `--check-release` 與 `pine-release` 建置。12 月 6 日共 197 列。財報 174 列：167 個「財報欄位與期間」、官方範例的 `EARNINGS_PER_SHARE/TTM`、`request.financial`、`request.earnings` 及四個 `earnings.future_*` 變數。分析師 13 列：七個 `syminfo.recommendations_*` 與六個 `syminfo.target_price_*`，本站與 FinMind 都沒有分析師評等及目標價資料。另有使用者決定不核對的 10 列：`use_bar_magnifier` 本站已實作，但 TradingView 需 Premium 方案才能執行；`chart.bg_color` 與 `chart.fg_color` 回傳個股頁圖表 Vela 深色主題的背景 `#151619` 與文字色 `#b2b5be`，使用本站配色；`chart.left_visible_bar_time` 與 `chart.right_visible_bar_time` 取決於捲動與縮放後的可見範圍，兩邊預設顯示的 K 棒數不同；`calc_on_every_history_tick` 本站尚未實作，TradingView 需 Premium 或 Ultimate 方案才能執行；`syminfo.employees`、`syminfo.shareholders`、`syminfo.shares_outstanding_float` 及「跨股及週線的公司股數、股東數與市值」兩邊的資料來源與時點不同，以本站資料為準。

12 月 7 日使用者決定先發布，再加入 33 列，共 230 列：本站不提供警報，所以 `alert`、`alertcondition`、`@strategy_alert_message` 與 `runtime.calculation.mode` 的警報模式 4 列沒有本站功能可比；分價量 20 列（`footprint`、`volume_row` 與 `request.footprint`）的算法已用 TradingView 自己的分鐘 K 逐價核對，但 TradingView 以收到資料的時間切分鐘，約 1% 的分鐘在交界處的成交與交易所時間不同，不跟隨；`bid`、`ask`、`aggressor_side` 3 列本站與 FinMind 都沒有同源資料；`request.dividends`、`request.splits`、`request.currency_rate` 與三個 `dividends.future_*` 共 6 列，其他商品、時段與幣別於發布後補驗。剩下盤中即時更新的 11 列在 12 月 8 日盤中比對。

12 月 8 日盤中實測後，使用者選擇方案 B，這 11 列也寫入清單，共 241 列；同日晚間 12 列通過並移出後為 229 列。台積電一分 K 在 10:00 至 10:02 以 TradingView 的延遲行情即時執行（`testdata/pine-tv-taiwan-v6-realtime-20261208.json`，`scripts/pine-taiwan-v6-realtime.cjs`）：延遲行情的每根 K 棒都是整根一次送達，開高低收都是該分鐘第一筆成交，同一根 K 棒沒有盤中更新與還原可以實測。本站用同樣的 K 棒重播，var、varip、EMA、SMA、累計、最高值與 `ta.rci` 的數值全部相同，重載後的歷史 112 個值也全部相同；不同的是 K 棒狀態：TradingView 把整根送達的新 K 棒當成即時 K 棒（`barstate.isnew`、`isconfirmed`、`isrealtime` 同時成立），本站當成歷史 K 棒。同日晚間改成與 TradingView 相同（`web/pine-realtime-build.ts`：上線後才送達的 K 棒一律以即時 K 棒執行，即使第一次更新就已收盤），引擎雜湊由 bdfa1ad7 變為 42fe1095，全部引擎報告在新引擎重跑：169 個值全部相同（`reports/pine-v6-realtime-realtime.json`），`open`、`high`、`low`、`close`、`volume`、`ta.rci`、`indicator`、var 與歷史序列、即時更新與 rollback 共 9 列通過並移出清單。同日使用者決定本站進階分析不需要對照 TradingView 的策略，`strategy.max_runup` 與 `strategy.max_runup_percent` 的盤中重算不再實測。其餘每一列仍須通過；清單上的列一旦通過或不在台股 v6 清單，發布檢查會要求移除。發布檢查通過時印出通過與明列待驗證的列數。

**匯率（2026-12-08 決定）：** `request.currency_rate` 採用臺灣銀行牌告即期買賣中價（FinMind `TaiwanExchangeRate`），不與 TradingView 對照。TradingView 用 ICE（`FX_IDC`）報價，兩者來源不同。

**明列待驗證的資料問題（2026-12-08 決定）：** 下列問題不是 Pine 清單的列，記在這裡待資料補齊後再驗。

- 6531 愛普＊ 2021 年 10 月 18 日分割：本站只有分割參考價，缺少原股數與新股數，需要股數的腳本在該檔回報「本站只有分割參考價，缺少原新股數」（12 月 8 日 Pine 腳本通知執行 #11 的唯一錯誤）。
- 台積電 2009 年 7 月 15 日除權：FinMind 缺這筆配股紀錄。依使用者決定，2026 年 12 月 9 日以證交所除權息明細（每股現金 2.999892 元、每千股無償配股 5 股）補登在 `internal/httpapi/pine_share_dividends.json`，該日以前的還原價包含 1.005 的配股因子。2021 年起的核對期間不受影響；成交量跨股日 K 的原生索引改記新的登錄檔雜湊，重播結果與先前相同。

**明列例外（2026-12-07 決定）：** 同一份清單的 `exceptions` 記下使用者接受的三項對照失敗，每項都寫明確切的差異。發布檢查只在失敗與記錄完全相同時放行；多出或改變的差異照樣擋住，記錄的失敗不再發生時也要求移除。

- `quarterly-precision`：季報來源剩下的 15 筆同日收盤值（鴻海毛利 5 筆是 TradingView 的浮點殘值；鴻海與環球晶的加權股數及 EPS 是後期財報的比較期數字；環球晶現金及短期投資、不動產廠房設備淨額 4 筆），加上九種週期中同一批欄位的值與殘值差異，以及分鐘圖最新一季財報的落點時間（一分 K 原生在 11 月 24 日 11:27、本站在 11:35；五分到六十分 K 本站在 11 月 23 日 09:00 多一筆），以這些差異的雜湊比對。
- `renko-atr-box`：00981A 日 K 七種 ATR 長度的格距、百分比對照中 ATR 14 Renko 一欄（2,920 筆中 2,489 筆），以及三個截止日的回放（本站格距 1.57、0.79、1.09，TradingView 0.70）。ATR 原始值仍須相同，用 TradingView 的 0.70 格距重播三個回放仍須全部相同，其他 Renko 與百分比欄位仍須為零差異。12 月 8 日使用者交由我依本站樣式判斷：本站維持以截止日的 ATR 決定格距，與個股頁其他圖表一致，不再追查 TradingView 的格距選擇規則，這項例外照記錄保留。
- `renko-ticker-order`：`ticker-v6` 的 `renkoInherit`、`renkoModify` 兩個百分比 Renko 代號字串，只接受 inputs 鍵順序不同、內容相同；TradingView 同一腳本兩次執行就回傳兩種順序。

逐棒數值驗收以被核對 K 棒的台灣交易日為準，從 **2021 年 1 月 1 日（含）至選定分析日（含）**。個股、週期或資料源較晚開始收錄時，從實際收錄日起核對。2021 年以前的 K 棒保留作歷史參考。若區間內的輸出依賴前收、均線暖機或上期財報，須確認兩邊有相同的前期輸入。缺少時將受影響的日期和輸出列為待驗證。

**舊式財報證據已淘汰（2026-12-05）：** 普通股與年報股數、帳面價值、資產負債表、資產負債比率、半年報、鴻海權益科目、財報精度、利潤率、財報年增率及營收成本共十一條舊式證據，固定了財報處理程式的原始碼與 API 回應雜湊，A4～A6 的財報修正後已全數失效，重新產生又需要測試資料庫。這些欄位改以 v6 財報探針（`pine-v6-probe-financial1`～`5`）的原生逐棒對照為準；原報告與測試資料保留為歷史紀錄，不再為任何列加註或認證，也不再是發布門檻，只由普通股證據認證的案例列「台積電季報與年報普通股、半年報缺值及跨股股數精度」一併移除。

#### v6 原生探針

每個主題一份 v6 原稿（`testdata/pine-tv-taiwan-v6-<主題>-20261203.pine`），逐棒 plot 自己的開高低收量與收盤時間，以及受測函式的輸出。`scripts/pine-tv-capture.js` 在「Pine 相容性驗證」版面原樣執行原稿，存下每根 K 棒的原生輸出；有繪圖物件時，另存最後一根之後圖上的線、標籤、方框、表格、linefill 與 polyline。`scripts/pine-tv-ingest.mjs` 把擷取檔與索引存進 testdata，原稿中的 `// @check` 註解可為一列另指定 plot 或繪圖欄位。`scripts/pine-v6-probe.cjs` 以相同 K 棒在本站引擎重播：同一索引其他週期的擷取當作 `request.security` 的來源行情，最後的繪圖狀態依 `scripts/pine-v6-drawings.cjs` 換成相同表示（bar_index 座標、RRGGBBAA 顏色、Pine 常數名稱）後逐欄比對。報告綁定建置的 runtime 雜湊，由 `web/scripts/pine-probe-certificates.mjs` 換算成逐項證書。

跨週期探針在台積電日、週、月與 60 分 K 執行 `request.security` 的週、月、日請求（含 `lookahead`、`gaps`、元組、`bar_index`、`time_close` 與指標運算），17 欄逐棒一致。`request.security_lower_tf` 與日 K 請求 60 分資料另成一支探針，日 K 與 60 分 K 的 11 欄逐棒一致。同一圖表只載入近期 K 棒時，原生腳本也只從圖上第一根開始計算，所以擷取前須先載入完整歷史。

繪圖探針在日 K 與 60 分 K 每根建立並修改線、標籤、方框與 linefill，逐棒 plot 各 getter，並在最後一根設定表格與 polyline。比對找出並修正了：

- **物件上限：** 原生的線、標籤、方框與 linefill（上限取 `max_lines_count`）最多保留上限加 5 個；第六個多出的物件建立時，刪除最舊的存活物件直到回到上限。7,859 根日 K 的每根數量都吻合。
- **linefill：** 線被回收後，linefill 仍留在 `linefill.all`，但圖上不再畫出。
- **預設值：** 方框文字預設為白色；表格儲存格文字預設為 `color.black`（#363A45）、字級 `size.auto`。
- **標籤格式：** `label.set_text_formatting` 的粗體與斜體會帶到圖上。

106 列中 100 列在兩個週期都一致。

plot 探針（`pine-tv-taiwan-v6-plots-20261204`）在台積電與聯發科日 K 執行 `plot`（前後偏移、`display.none`、`display.data_window`、斷線、柱狀、階梯、圓點）、`plotshape`、`plotchar`、`plotarrow`、`plotcandle`、`plotbar`、`bgcolor` 與 `barcolor`。2021 年起兩檔八列逐棒一致，包括逐棒的 plot 顏色、K 線顏色、帶透明度的背景色與 K 棒著色。比對找出並修正了：

- **偏移：** 原生資料把值存在算出它的 K 棒，繪圖時才移 `offset` 根；站內序列存在畫出它的 K 棒。重播依原稿的 `offset` 對位後比對，移出資料兩端的 K 棒不比。
- **plotchar 的值：** `plotchar(cond, location = location.top)` 原生記 1／0，常用來在資料視窗看數值；站內原本只替 plotshape 與絕對位置的 plotchar 建數值序列，現在比照 plotshape，布林值記為 1／0。
- **K 線與美國線：** 擷取把 `plotcandle`、`plotbar` 的四個價位存成「標題.open」等欄位，重播讀站內同名序列的開高低收。

- **顏色：** 原生資料逐棒存的是值，經調色盤的 `valToIndex` 對到顏色；擷取另存調色盤，重播把兩邊換成 RGBA（透明度取兩位小數）後比對，欄位寫成「標題#color」。

hline／fill 探針（`pine-tv-taiwan-v6-hline-fill-20261204`）在同兩檔執行四條 `hline`（實線、虛線、點線、`display.none`）與三個 `fill`（兩條 hline 之間、兩條均線之間依交叉變色、`display.none`）。兩者沒有逐棒值，擷取另存原生的 `bands`、`filledAreas` 與預設樣式，重播逐項比對價位、顏色、線型、粗細、兩端與是否顯示；變色的填色逐棒比對顏色。兩列在兩檔都一致。比對找出並修正了：

- **hline 之間的填色：** `fill(h1, h2)` 原本被站內丟掉（只認得 plot 當兩端）。現在被填色引用的 hline 會建一條各介面都不顯示的價位序列，當作填色的兩端；「樣式」分頁不列出這條序列。

log 探針（`pine-tv-taiwan-v6-logs-20261204`）在台積電日 K 最後一根以 `log.info`、`log.warning`、`log.error` 記 18 則訊息：預設數字格式（千分位、三位小數、`NaN`、`-0`、1e21 全展開）、布林與字串、`#.##`、`percent`、`integer`、`date`（以 UTC 格式化）、陣列、單引號跳脫、參數順序與多行。本站逐則的層級、時間戳與內文都一致（`scripts/pine-v6-logs.cjs`）。比對找出並修正了：

- **未定型的 na：** `log.info("{0}", na)` 原生在編譯時以 `Wrong type name: "na"` 報在呼叫開頭，站內原本印出 `NaN`；現在同樣拒絕。
- **面板格式：** 原生面板寫「[時間]: 訊息」，站內 Pine Logs 補上冒號。

`runtime.error` 探針（`pine-tv-taiwan-v6-runtime-error-20261204`）在第 100 根停止，原生為 `RE10142`、`Error on bar 100: 停止 6.42507`、第 4 行，站內訊息相同。`alert()` 與 `alertcondition()` 只在即時 K 棒觸發，歷史資料沒有原生紀錄可比，維持待驗證。

**TradingView 警報（2026 年 12 月 7 日）。** 12 月 6 日經你同意，在台積電五分 K 上建立三個 TradingView 警報：`alert()` 的任何呼叫、`alertcondition` 的「Down bar」（每根 K 棒收盤一次）、策略的成交。12 月 7 日收盤後讀回警報紀錄：

- **觸發次數**：`alert()` 在 09:00 到 13:20 共 53 根 K 棒各觸發一次，收盤撮合不另成一根。訊息結尾都是 `alert`，也就是警報伺服器上的 `runtime.calculation.mode` 是警報模式。「Down bar」觸發 15 次，策略成交 6 次。
- **每根只有開頭約一分鐘**：每次觸發都在該根開盤後 21 分鐘，延遲行情約落後 20 分鐘，所以警報讀到的收盤價與成交量只有該根開頭約一分鐘。例如 09:05 那根，警報是 2190 元、178,000 股，收盤後圖表上是 2185 元、1,217,000 股。這是 TradingView 延遲行情的時間差，本站不跟隨。
- **還原輸入**：以圖表的開盤價加上警報印出的收盤價與成交量重組當天的 K 棒，6 次策略成交（都在交叉後下一根的開盤價）和「Down bar」的 15 次都算得出來。只有 09:00 那根照重組會多觸發一次「Down bar」：警報收盤 2215 低於圖表開盤 2220（開盤撮合價），TradingView 卻沒有觸發，所以警報伺服器讀到的這根開盤價不得而知，這根待驗證。
- **佔位字**：`{{time}}` 寫成 `2026-12-07T01:05:00Z`，`str.tostring(time)` 寫成 `1796620800000`。`{{strategy.order.action}}` 是 `buy`、`sell`。`strategy.close("L")` 的 `{{strategy.order.id}}` 是 `Close entry(s) order strategy.close_0`。

本站用同樣的輸入逐根即時重播（`scripts/pine-taiwan-v6-alerts.cjs`），看當時個股頁的「警示紀錄」會收到什麼：

- `alert()` 53 根都觸發，時間、收盤價、成交量的寫法逐字相同；只有結尾是 `chart`，因為警示紀錄來自圖表本身的執行，不是另一份警報模式的執行。
- `alertcondition` 觸發的 K 棒與 TradingView 相同（09:00 那根同上）。但訊息原樣顯示 `down|{{time}}|{{close}}|{{volume}}`，沒有代換佔位字。
- 策略的 6 次成交，時間、價格、口數都相同。但沒有成交警報，`@strategy_alert_message` 沒有作用。

**本站不提供警報（12 月 7 日決定）。** 你看過上面的比對後決定刪除警報功能，個股頁的「警示紀錄」已移除。腳本裡的 `alert()`、`alertcondition()`、`@strategy_alert_message` 照常編譯與執行，但不產生任何紀錄或通知；`runtime.calculation.mode` 在本站一律是圖表模式。TradingView 上的三個探針警報也已刪除。這四項沒有可對照的本站功能，保留待驗證。[TradingView 警報紀錄與 K 棒](../testdata/pine-tv-taiwan-v6-alerts-20261207.json) · [本站重播](../reports/pine-taiwan-v6-alerts.json)

代號探針（`pine-tv-taiwan-v6-tickers-20261204`）在最後一根記下 14 個代號字串：`syminfo.tickerid`、`ticker.standard`、`ticker.heikinashi`（`={"inputs":{},"symbol":…,"type":"BarSetHeikenAshi@tv-basicstudies-60!"}`）、`ticker.new` 的時段與調整（`session.regular`、`backadjustment.off`、`settlement_as_close.inherit` 不寫入）、`ticker.modify` 疊在平均 K 線上（時段包進 `symbol`）、`ticker.inherit` 換商品保留圖種與時段。站內逐字一致。

圖種代號探針（`pine-tv-taiwan-v6-chart-tickers-20261204`）於 2026-12-04 盤中執行，以 `barstate.islastconfirmedhistory` 在 2026-12-03 那根記下 `ticker.renko`（ATR、Traditional 含影線與 OHLC）、`ticker.linebreak`、`ticker.kagi`、`ticker.pointfigure`（hl／Traditional、close／ATR）共 6 個代號字串。浮點輸入即使是整數也帶小數點：磚格 `"boxSize":50.0`、Kagi 反轉 `"reversalAmount":3.0`；整數輸入維持整數（`lb`、`atrLength`、點數圖的 `reversalAmount`）。本站原本寫成 `50`、`3`，已改為相同格式，6 個字串逐字一致。`PercentageLTP` 的 `percentageLTP` 是否也帶小數點尚無原生證據，待驗證。

常數探針（`pine-tv-taiwan-v6-constants-20261204`）以 `str.tostring` 在 2026-12-03 那根記下 198 個內建常數的值（顏色以 `color.r/g/b/t` 記錄），26 行 Pine Logs 與本站逐字一致，例如 `extend.both` 是 `b`、`label.style_label_lower_left` 是 `llwlf`、`location.abovebar` 是 `AboveBar`、`strategy.oca.cancel` 是 `ONE_CANCEL_OTHERS`、`math.pi` 寫成 `3.1415926536`。`backadjustment`、`barmerge`、`display`、`hline.style_*`、`order`、`plot.linestyle_*`、`plot.style_*`、`scale`、`settlement_as_close`、`strategy.long／short` 與 `text.format_*` 是各自的型別，TradingView 不接受 `str.tostring`（CE10123：「An argument of "const backadjustment" type was used but a "series float" is expected.」），這 44 個常數要另以用法驗證。用法探針（`pine-tv-taiwan-v6-typed-constants-20261204`）以 `array.sort`／`array.sort_indices` 驗證 `order.ascending`／`descending`，以 hline 樣式驗證 `hline.style_solid`／`dashed`／`dotted`，以 label 的 `text_formatting` 驗證 `text.format_none`／`bold`／`italic`，台積電日 K 8 列一致。代號設定探針（`pine-tv-taiwan-v6-ticker-settings-20261204`）以 `ticker.new`／`ticker.modify` 記下六個設定常數產生的代號：`backadjustment.on` 寫成 `"backadjustment":"default"`，`off` 與 `inherit` 不寫入；`settlement_as_close.on`／`off` 寫成 `true`／`false`，`inherit` 不寫入；7 個字串與本站逐字一致。`barmerge` 四個與 `strategy.long`／`short` 待收盤後擷取，`display`、`plot.style_*`、`plot.linestyle_*`、`scale` 共 26 個屬畫面樣式，待圖例證據。

請求選項探針（`pine-tv-taiwan-v6-request-options-20261204`）在台積電日 K 與週 K 比對 7 欄：`ignore_invalid_symbol` 請求不存在的代號、`calc_bars_count`（日、週）、同週期 `lookahead_on`（含 `close[1]`）、依位置傳入 `gaps` 與 `lookahead`，以及 `security_lower_tf` 以 `ignore_invalid_timeframe` 請求較高週期。2021 起日 K 1,436 根、週 K 304 根逐欄一致。較高週期的 `security_lower_tf` 原生回傳 na 陣列 ID，不是空陣列；直接取 `array.size()` 會以 `RE10052` 停止。重播時，本站無法解析的代號以個股頁的 404 錯誤回覆。

v6 對 na 的集合 ID 呼叫內建方法時，原生依類型停止：array 為 `RE10052`、matrix 為 `RE10053`、map 為 `RE10037`，訊息為 `Cannot call <類型> methods when id of <類型> is na.`，並標出呼叫所在行。本站改為相同代碼、訊息與行號（`pine-tv-taiwan-v6-{lower-invalid-tf,na-matrix,na-map,na-push}-20261204` 四則逐字一致）。na map 的 `size()` 原生回傳 0、不報錯，本站相同。原生會略過結果未被使用的程式碼：只 `array.push()` 到之後不再讀取的 na 陣列時不報錯；本站仍會報錯，待驗證。

**待驗證：`ta.rci` 的最後一位。** 震盪指標探針的 `ta.rci(close, 10)` 在台積電日 K 有 295／1,436 根、5 分 K 有 2,292／10,000 根與原生差 1–2 ulp（相對差最多 4.3e-16）；其餘逐棒相同。本站以時間名次與價格名次（同值取平均名次）的共變異除以兩者標準差。窗內沒有同值時 364 根全部一致。原生值只取決於兩個名次和：s＝Σ(時間名次−5.5)(價格名次−5.5)、o＝Σ(價格名次−5.5)²，3,950 組 (s, o) 沒有一組在不同 K 棒得到不同值。分子 s/10×100 兩邊相同；o 為 54、71.5、77、78、81.5 等 12 組時，原生的分母偏離 √8.25×√(o/10) 1–4 ulp。已試過的算法都無法重現：古典 6Σd² 公式、同值修正 Spearman、平方和減平方均值、逐項除以 n、Welford，以及各步驟保留較高精度。這不是可以確認的數值轉換，所以不對齊。

繪圖型別探針（`pine-tv-taiwan-v6-drawing-types-20261204`）在台積電日 K 最後一根建立 line、label、box、linefill、table 儲存格與 polyline，物件數不超過上限，不受最後一根回收規則影響。逐欄比對各型別的數量、座標、文字與顏色，以及 `line(na)` 等七個型別轉換、`color.t`、`max_bars_back`、`matrix.set` 與 `matrix.submatrix`，17 列一致。未指定時，原生 label 底色為 `#2962FF`、文字色為白色，box 文字為空字串。另以黃、白、黑底與 `label.style_none`、`label.style_text_outline` 的 label 確認，未指定文字色時一律是白色；本站 v6 已改用同樣的 label 預設值（原本由繪製端依底色對比選黑或白），box 文字在本站模型仍為未設定，畫面相同。此探針的畫面一致，其他底色待驗證。

語言探針（`pine-tv-taiwan-v6-language-20261204`）在台積電日 K 逐棒輸出 21 個運算子（含 `7 / 2`、序列整數相除、負數取餘數、浮點取餘數、複合指定、`:=`、固定與動態索引的歷史參照）、13 個關鍵字（`and`、`or`、`not`、`if` 運算式、`for` 與倒數步進、`for...in` 與索引、`while`、兩種 `switch`、`var`、`varip`、`type`、`method`、`enum`）與 12 種型別宣告（`const`、`simple`、`series`、基本型別、`color`、`array`、`matrix`、`map`、`chart.point`）。2021 年起 46 列逐棒一致。2026 年 8 月新增的 `once`（區塊只在條件第一次成立的已收盤 K 棒執行，條件可省略）另以 `pine-tv-taiwan-v6-once-20261204` 核對有條件、無條件與多行區塊，逐棒一致。`export`、`import` 屬函式庫（C4），繪圖物件型別見繪圖探針，`footprint`、`volume_row` 待足跡請求探針。

關鍵字探針（`pine-tv-taiwan-v6-keywords-20261204`）補上執行器索引的關鍵字與內建列：以 `import TradingView/ta/14 as TVta` 的別名呼叫 `ema2`、`donchian`（`as`），`for` 迴圈中的 `break`、`continue`，`to`／`by` 的正向與倒數步進，`for [i, v] in` 陣列與映射（`in`），`if`／`else if`／`else`；`na` 變數的浮點、整數缺值，以及 `na()`、`nz()` 與 `na` 顏色；`//@version=6` 的整數相除（`bar_index / 4`、`7 / 2`）與 `and`／`or` 短路求值（右側函式只在需要時執行）；`map.new<string, float>`、`map.new<int, bool>` 的大小、插入次序與走訪，`matrix.new<float>`／`<int>`／`<string>` 的形狀、初始缺值與平均。台積電日 K 11 列逐棒一致。原生把 `na` 顏色記為沒有調色盤項目，本站記為完全透明，兩者都不繪製；`scripts/pine-v6-probe.cjs` 比對顏色時把兩者視為相同。擷取腳本改為先移除同名指標再加入，否則 TradingView 只在原指標上更新，會讀到舊的輸出。

型別轉換探針（`pine-tv-taiwan-v6-conversions-20261204`）以 `@check 執行語意/"…"` 核對三個執行語意列：`int()` 對正負數截尾、`float()`、v6 的 `bool(na)` 為 false 與數值轉布林、`str.tonumber` 的合法與不合法字串、`math.round`／`int` 遇 `na`、`na` 參與運算與比較、三元式一支為 `na`、字串 `na`、`color(na)`（「na 與型別轉換」）；取餘數、乘除與加減、`not`／`and`／`or` 的優先序（「運算子與優先序」）；`input.int` 最小值、`input.bool`、`input.source`、空字串 `input.timeframe` 取圖表週期（「腳本輸入」，覆寫值見圖例輸入探針）。另比對 `hour`／`minute`／`dayofweek` 指定 UTC、紐約、UTC+14 時區，`time()` 的交易時段與 `str.format_time` 指定時區，台積電日 K 3 列與 5 個時區欄逐棒一致。「交易時段、調整價與時區」列另需調整價，由調整價探針（`pine-tv-taiwan-v6-adjustments-20261204`）在同一列核對 `ticker.new(…, adjustment.dividends)` 的開高低收量、`adjustment.splits` 的收盤與量，以及上述時區欄與交易時段外的 `time()`。重播以站內快照（`/prices`、`/pine-adjustments`，`scripts/pine-v6-site-paths.mjs` 第四個引數為第一個日 K 日期）用本站的 `loadPineDataset` 建調整後 K 棒，從本站日 K 的第一天 2021-08-02 起比對（`pine-tv-ingest.mjs --from`）。明確指定的 `adjustment.dividends`／`splits` 要求 TaiwanStockSplitPrice 與 TaiwanStockParValueChange 全期有 FinMind 的回覆。FinMind 成功回傳 0 筆的季度（`no_data`）只在上市櫃股票（有漲跌幅限制）且區間內每個超出 12% 的開盤跳空都落在已記錄的除權息、分割、面額變更或減資日時，視為沒有企業行動，否則仍回 422 並指出跳空日；興櫃股票仍須有成功抓取的紀錄。2021-01-01 至 11-03 由 FinMind 回補後，2026-12-05 以 12-04 收盤後的原生擷取與分析日 12-04 的站內快照重播，台積電日 K 2021-08-02 起 1,299 根、14 欄逐棒一致。TradingView 的除息調整後價格取到小數第八位（2021-08-02 開盤原生 530.86233894，未捨入為 530.8623389382343），本站調整後的開高低收同樣取到小數第八位。除權息紀錄依到站時間判定可見性：2021 年的紀錄 12-04 才回補，分析日 12-03 仍回 422「除息資料版本截至分析日缺少可得時間證據」。

換行探針（`pine-tv-taiwan-v6-wrapping-20261204`）在圓括號、方括號與函式呼叫內以 1 到 17 格不同縮排換行，包括函式引數、`array.from`、括號內的三元運算、`request.security` 的元組、巢狀呼叫、字串串接與歷史索引，台積電日 K 7 欄逐棒一致（「括號內換行」）。

合併方式探針（`pine-tv-taiwan-v6-barmerge-20261204`）在台積電日 K 與週 K 以 `request.security` 取週 K，分別指定 `barmerge.gaps_on`、`barmerge.gaps_off`、`barmerge.lookahead_on`（搭配 `close[1]`）、`barmerge.lookahead_off`，以及缺口與前視同時開啟。日 K 1,437 根、週 K 304 根逐棒一致，四個常數列通過。策略方向探針（`pine-tv-taiwan-v6-strategy-directions-20261204`）在均線交叉時分別以 `strategy.long`、`strategy.short` 進場，反向進場即反手。台積電日 K 1,436 根的部位、均價與已平倉筆數逐棒一致。

繪圖集合探針（`pine-tv-taiwan-v6-all-delete-20261206`）於 2026 年 12 月 6 日在台積電日 K（7,860 根）與 60 分 K（10,000 根）執行：每根畫兩條線、一個標籤及兩線間的填色，線與標籤上限各 12，每 4 根刪一次填色、每 3 根刪一次線與標籤，逐棒記錄 `line.all`、`label.all`、`linefill.all` 的數量與最舊物件的座標。自 2021 年起日 K 1,437 根、60 分 K 7,185 根的 9 欄逐棒相符，含刪除線後連帶消失的填色，`line.all`、`label.all`、`linefill.all`、`line.delete`、`label.delete`、`linefill.delete` 通過。股票的 `syminfo.expiration_date` 兩邊均為缺值。`ta.rci`（收盤 10 與 30、hl2 5、成交量 9）的值在最後一兩位有效數字不同，相對差小於 1e-15：以整數排名算出的皮爾森係數，試過置中與未置中、母體與樣本、平方根拆分、乘 100 的位置等 70 多種運算順序，最多只有約 43% 的 K 棒逐位相同，原生值也不是精確值的正確捨入，`ta.rci` 保留待驗證。[原生擷取](../testdata/pine-tv-taiwan-v6-all-delete-20261206.json) · [本站重播](../reports/pine-v6-probe-all-delete.json)

宣告探針（`pine-tv-taiwan-v6-declaration-20261206`）於 2026 年 12 月 6 日收盤後在台積電日 K、週 K 與 60 分 K 執行一支策略：位置參數給標題、簡稱與 overlay，其餘具名指定 `calc_bars_count = 2000`、初始資金 500,000、固定 2 股、`pyramiding = 2`、0.1425% 手續費與新台幣，以 5 日與 20 日均線交叉進出。部位、權益、淨利、未平倉與已平倉筆數，以及 `time_close` 與其減去 `time` 的長度，在日 K 1,437 根、週 K 304 根、60 分 K 2,000 根逐棒相符；日 K 62 筆已平倉交易的淨利同為 2,694.4477499999994。`strategy` 宣告與 `time_close` 變數通過。`timenow` 以「不早於該棒收盤時間」逐棒核對，兩邊在歷史 K 棒上都是執行當下的時間。[原生擷取](../testdata/pine-tv-taiwan-v6-declaration-20261206.json) · [本站重播](../reports/pine-v6-probe-declaration.json)

函式庫探針（`pine-tv-taiwan-v6-library-20261206`）：2026 年 12 月 6 日經使用者同意，在 TradingView 以私人方式發布 v6 函式庫 StockProbeLib 兩個版本，匯出函式、型別、方法、列舉與帶歷史參照的函式；第 2 版只把 `diff` 的倍數由 2 改為 3。指標同時匯入第 1 版與第 2 版，在台積電日 K 與 60 分 K 擷取。本站重播載入同樣兩個版本的原稿，日 K 1,437 根、60 分 K 7,185 根的 5 欄逐棒相符，兩版 `diff` 分別得到 2 倍與 3 倍，`library`、`export` 與「函式庫版本解析」通過。匯入路徑原為發布帳號名稱，存檔時改為 `SiteUser`，不影響執行結果。[原生擷取](../testdata/pine-tv-taiwan-v6-library-20261206.json) · [本站重播](../reports/pine-v6-probe-library.json)

資料錯誤探針（`pine-tv-taiwan-v6-data-errors-20261206`）在台積電日 K 核對不會中止腳本的資料錯誤與缺值：超出歷史的 `close[4000]` 與 `close[bar_index + 1]`、`ignore_invalid_symbol` 請求不存在的商品、執行期除以零、無法轉換的 `str.tonumber`、缺值參與加法、比較、`math.max`、`nz`、`fixnan`，以及標籤上限 5 時的數量與最舊標籤位置。1,437 根 12 欄逐棒相符，「資料錯誤、缺值與資源限制」通過。以常數 0 為除數時，兩邊都在編譯階段回報「Division by zero」（原生為第 14 行第 9 欄）；以常數 0 取餘數兩邊都可編譯。[原生擷取](../testdata/pine-tv-taiwan-v6-data-errors-20261206.json) · [本站重播](../reports/pine-v6-probe-data-errors.json)

缺資料探針（`pine-tv-taiwan-v6-missing-data-20261206`）依「本站未收錄的數列仍須核對缺值與錯誤處理」，以不存在的代碼搭配 `ignore_invalid_symbol = true` 呼叫 `request.economic("TW", "NOSUCHFIELD")`、`request.quandl("NOSUCH/NOSUCH")` 與 `request.seed("seed_nosuch_repo", "NOSUCH")`。原生三者在每根都是缺值；本站 API 對三個請求都回 404（總經為「Invalid symbol: ECONOMICS:TWNOSUCHFIELD」，另兩者為「本站尚未登錄此資料集、欄序或 Pine Seeds 商品」），個股頁因此也回傳缺值，1,437 根逐棒相符，三項通過。本站回應於 2026 年 12 月 6 日自正式站 API 記錄。[原生擷取](../testdata/pine-tv-taiwan-v6-missing-data-20261206.json) · [本站 API 回應](../testdata/pine-site-taiwan-v6-missing-data-20261206-api.json) · [本站重播](../reports/pine-v6-probe-missing-data.json)

語意探針（`pine-tv-taiwan-v6-semantics-20261206`）在台積電日 K、60 分 K、週 K 與月 K 執行：`var` 累計與最高價、`close[1]`、`nz(close[3])`、`ta.barssince`、`bar_index`；迴圈加總的函式、函式內 `var` 計數（含隔棒才呼叫的第二個呼叫點各自計數）、函式呼叫函式、`method`、`if` 區塊內的區域變數；以及以 `request.security` 取週 K 收盤（`gaps_off`／`gaps_on`）、週 K `close[1]` 配 `lookahead_on`、月 K 最高價與月 K 時間（`gaps_on`）。日 K 1,437 根、60 分 K 7,185 根、週 K 304 根、月 K 71 根全部逐棒相符，「歷史逐棒執行」「函式與作用域」「跨週期 gaps 與 lookahead」三項執行語意通過。[原生擷取](../testdata/pine-tv-taiwan-v6-semantics-20261206.json) · [本站重播](../reports/pine-v6-probe-semantics.json)

成交模型探針（`pine-tv-taiwan-v6-fills-20261206`）是一支策略：權益 20% 下單、滑價 2 tick、每筆委託 20 元手續費、`pyramiding = 3`，EMA 8／21 向上交叉時同時下限價單「L」與停損單「L2」，向下交叉全部平倉，另以 tick 數設定停利停損。在台積電日 K 與 60 分 K 擷取原生輸出與策略測試器的 104 筆交易。原生在 2021 年 7 月持有 L、L2、L2 時，仍讓 7 月 13 日下的「L」於 7 月 16 日成交，同時持有 4 筆：加碼上限在下單當下檢查，已接受的掛單成交時不再檢查。本站原本在成交時又檢查一次而拒絕這筆，2026 年 12 月 6 日起改為只在下單時檢查，之後部位、均價與已平倉筆數逐棒相符。權益、淨利、毛利與毛損原本還有相對 1e-13 以下的差異，依原生策略測試器的 104 筆交易釐清兩條規則後已逐位相符：同一張平倉單的固定手續費依股數分攤到多筆交易時，每份取 10 位有效數字（595 股中的 297 股分到 9.983193277），103 筆平倉交易全部相同；毛損為已平倉交易的虧損加上未平倉部位的進場手續費，淨利為毛利減毛損，原本只用於百分比手續費，現在也用於每筆固定手續費。12 月 6 日重新凍結（runtime 915424d0）後，驗證版重播日 K 與 60 分 K 全部欄位逐棒相符，這項執行語意已通過。[原生擷取](../testdata/pine-tv-taiwan-v6-fills-20261206.json)，[本站重播](../reports/pine-v6-probe-fills.json)

圖表狀態、時間函式與三支 `ta` 探針在 2026 年 12 月 4 日收盤後另擷取台積電 1、10、15、30 分 K，各 10,000 根，1 分 K 從 10 月 12 日起。這些擷取的最後一根都不是即時 K 棒。逐一重播後，圖表狀態 40 列、`ta` 均線 37 列、`ta` 變數 11 列、時間函式 34 列在日 K、60 分 K 與 1、5、10、15、30 分 K 全部一致。

- **週期時間的暖機：** TradingView 圖上載入的 K 棒比擷取多（`seriesBars`：15 分 K 多 260 根、30 分 K 多 737 根），`time("M", "", "UTC")`、`time_close("W", "", "America/New_York")` 在擷取的第一根就有值；重播只有擷取的 10,000 根，第一天是 na，從第二個交易日起一致。依前期輸入不同的規則，`scripts/pine-v6-probe.cjs` 對帶週期的 `time()`／`time_close()` 在擷取早於圖上第一根且晚於核對起點時，從原生值第一次變動的 K 棒起比對，之前的根數記在報告欄位的 `warmup`，屬待驗證。
- **1 分 K 重播逾時：** 1 分 K 的時間函式超過瀏覽器測試工具原本 30 秒的上限，`executeChart` 改為可設定逾時，探針重播用 5 分鐘。
- **`ta.rsi` 的零值容差：** `ta.rsi(gappy, 7)` 在 1 分 K 有 71 根不同。2026 年 11 月 24 日收盤長時間停在 2,230 元，漲跌兩條均線以相同比例衰減，下跌均線在 12:05 那根降到 1e-10 以下（9.13e-11）時，原生由 60.74 變成 100，表示內建的 `down == 0 ? 100 : up == 0 ? 0 : …` 使用 Pine 的 1e-10 相等容差。`web/pine-math-build.ts` 改用同樣的容差，開發版重建後六個週期的 `ta.rsi` 都一致。重建後 48 支探針逐一重播，開發版未通過列由 284 降為 283。
- **`ta.dmi` 的 ADX 起始值：** 10、15、30 分 K 原有 8、3、2 根差 1 ulp（相對差最多 3.7e-16），都從 ADX 的第一個值（第 28 根）開始，之後衰減到相同。ADX 的 RMA 以前 14 個 dx 的平均起算，dx 是分數；+DM、−DM 與真實區間是價格跳動單位的倍數，逐項相加沒有捨入，所以 DI 一直一致。以原生 DI 反推 dx 試算：逐項相加差 8／3／2 根，由新到舊相加 30 分 K 差 16 根，逐項除以 14 再加在日 K 與 10 分 K 不同；補償（Kahan）加總與精確加總在六個週期全部一致。`web/src/pine-direction.ts` 的 RMA 起算改用補償加總，價格類輸入的結果不變。開發版重建後六個週期的 DI 與 ADX 從 2021 年起逐位元一致，`web/tests/pine-direction.test.mjs` 以這些擷取做回歸。重建（runtime `5263e5db`）後 48 支探針逐一重播，開發版未通過列由 283 降為 282。
- **待驗證：** `ta.rci` 在新週期同樣差 1–2 ulp，原因見上方 `ta.rci` 一節。

匯入與註解探針（`pine-tv-taiwan-v6-imports-20261204`）原樣 `import TradingView/ta/14`，呼叫其中十個函式（`dema`、`tema`、`t3`、`trima`、`kama`、`ao`、`rms`、`vhf`、`highestSince`、`changePercent`），並帶 `@description`、`@variable`、`@type`、`@field`、`@enum`、`@function`、`@param`、`@returns` 註解。原生在設定中把四個參數改為非預設值（長度 7、倍數 1.5、來源 hl2、改用 EMA）後擷取；擷取另存參數的宣告，重播把與預設不同的值以標題帶入站內，並帶入站內內建的 TradingView 函式庫。2021 年起 13 列在台積電日 K 逐棒一致。`export` 需要在 TradingView 發布函式庫，`@strategy_alert_message` 只影響即時警示，維持待驗證。

input 探針在台積電日 K 與 60 分 K 用預設值執行全部 13 種 `input.*` 與泛型 `input()` 的多載，含 `options`、列舉標題、時段、時間戳、週期與商品請求。數值逐棒 plot，字串在最後一根寫入表格。14 列都一致。

syminfo 探針在台積電、0050 與環球晶日 K 執行，比對的是站內個股頁實際算出的 syminfo：索引記錄一份站內 `/instruments/<代號>` 的回應快照（`pine-site-taiwan-v6-syminfo-20261203-instruments.json`），重播以 `web/src/pine-feed.ts` 從快照得出商品資訊，K 棒仍用原生擷取。TradingView 這個版面的台積電與 0050 代號為 `TWSE_DLY`，站內以同一代號查詢。字串欄位、價格級距與 `shares_outstanding_total`（含環球晶的 528114000.00000006）等 25 列一致。下列仍待驗證：

- **分析師資料：** `recommendations_*` 與 `target_price_*` 的原生值只在最近幾週出現。站內與 FinMind 的 95 個資料集都沒有券商評等或目標價，維持 na。
- **浮動股數：** `shares_outstanding_float` 是總股數扣除內部人與策略持有者後的股數。FinMind 沒有董監或大股東持股，本站每天讀證交所 t187ap11_L 與櫃買中心 mopsfin_t187ap11_O 的每月董事、監察人、經理人及大股東持股（含法人董事代表人與關係人，同一人只算一次），存為 MOPSInsiderHoldings；流通股數＝總股數 ×（1 − 內部人持股 ÷ 總股數），比例取小數第六位，與 TradingView 相同（台積電 0.933188、環球晶 0.527887）。只採分析日前已出表且不超過四個月的月份，之前為 na。**待驗證，以本站資料為準（使用者 2026-12-05 決定）：** TradingView 的比例來自 FactSet，2026-12-03 環球晶為緊密持有 47.2113%，正是 2026 年 10 月內部人持股對 2026-10-14 增資前 478,113,725 股的比例（47.17%～47.24%），乘上增資後 528,113,725 股就高估緊密持有約 2,350 萬股；本站以增資後股本計算為 42.77%。台積電股本未變，本站 6.6522% 對 TradingView 6.6812%，差 0.03 個百分點，推測為持股資料時點不同。
- **員工人數：** FinMind 只有員工酬勞與員工股利金額，沒有人數。
- **股東數：** 環球晶的 `syminfo.shareholders` 一致；台積電的原生值 64,891 其實是台半（5425）2023 年報的股東數，站內不沿用。
- **原生無值：** `employees` 與 `expiration_date` 在三檔原生都是 na，沒有可比的值。

一列通過的條件是每份擷取都零差異，且至少一份擷取有非 na 值；ETF 原生為 na 的欄位也算入比對。

事件探針（`pine-tv-taiwan-v6-events-20261204`）在台積電、0050、聯發科日 K 讀取盈餘、股利、分割、匯率與經濟數據，站內回應快照為 `pine-site-taiwan-v6-events-20261204-api.json`。從 2021 年起：

事件探針的兩項差異（2026 年 12 月 6 日查核）：其一，台積電 `splits.numerator`／`denominator` 原生為 251／250，本站為 201／200。本站依證交所換發與配股公告有四次配股：2005 年 1049／1000、2006 年 1029／1000、2007 年 251／250、2008 年 201／200；原生的最後一筆等於 2007 年，缺少 2008 年配股 0.5%（FinMind 股利政策 2008 年亦有股票股利 0.0504 元），依規則不照抄原生資料。其二，聯發科 2020 年 7 月現金股利原生為 10.50085926，本站為 10.5008593。原生多數股利值等於 FinMind 除權息結果轉成單精度浮點數後取 9 位有效數字（如 30.4053078、25.0002174），但 2020 年取到 10 位，2023 年原生 76.0066147 與 FinMind 結果 76.006607、股利政策加總 76.0066061 都不同，應為發行人調整後的每股金額，本站目前沒有這項來源。兩項維持待驗證。

- **一致：** 美國利率、CPI、非農就業與台灣利率三檔全期一致；0050 在 2025 年 6 月 18 日一拆四的分割分子、分母一致。
- **股利：** 原生的股利金額依之後的分割還原（0050 2020 年的 2.8 元顯示為 0.7），站內相同。除權息結果與股利政策回補到 2003、2005 年後，台積電與 0050 的 `dividends.gross`、`dividends.net` 從 2021 年起全部一致。同日除權又除息、而 FinMind 沒有當年股利政策可分出現金的事件（2004 年以前、FinMind 缺的 2009 年），該根回傳 na，不再使整段股利請求失敗。聯發科仍有 496 根不同：原生 10.50085926、73.00106050000001，FinMind 股利政策相加為 10.50085917、73.0010604，來源數字在 1e-7 量級就不同，待驗證。
- **缺資料改為 na：** 站內未收錄的總經數列（如台灣 GDP）與尚未匯入的匯率，請求改回 na，不再中斷整支腳本；不支援的幣別仍報錯。臺灣銀行牌告匯率（FinMind TaiwanExchangeRate，即期買賣中價，2021-01-04 起）已匯入；原生用 FX_IDC，美元兌台幣與站內中位數差約 0.1%，2021 年初約 1.1%，最大 3.4%，部分日期像錯開一天，屬報價來源不同，待驗證。
- **股票股利當分割：** 原生把每股配股 s 元換成每千股 floor(100·s) 股的分割（台積電 2005 年 0.499971 元為 1049/1000、2007 年 0.0499917 元為 251/250，聯發科 0.0199984 元為 1001/1000），站內照此計算，聯發科 2021 年起一致。台積電原生最後一次是 2007 年，少了證交所除權明細有的 2008、2009 年配股（2009 年每千股 5 股），站內 201/200 與原生 251/250 不同；另原生事件落在除權日的下一個交易日。兩者都像原生資料的缺漏，待驗證。
- **盈餘公布日：** 原生在公司的業績法說會後的第一個交易時段揭露該季盈餘（聯發科 2020 年第四季法說會 2021-01-27 16:00，原生 2021-01-28；遇休市落在下一根）。站內匯入公開資訊觀測站的法人說明會一覽（每月上市、上櫃各一次請求，每日排程更新上月至下月），以季末到申報期限之間、摘要點名該季的法說會定日，13:30 收盤後舉行的算下一日，沒有的季度仍用申報期限；台積電 6-K 之前的季度也照此補上。2021 年起聯發科盈餘差異由 544 根降為 334 根、台積電由 797 根降為 110 根，剩下的是原生採新聞稿數字（聯發科 9.35、站內財報 9.36；台積電 5.51、站內 5.5）與台積電 2021-01-18 一次原生晚於法說會隔日。
- **下一次股利（`dividends.future_amount`、`future_ex_date`、`future_pay_date`）：** 2026 年 12 月 4 日原生快照（`pine-tv-taiwan-v6-future-events-20261204`）每根 K 棒都給同一份下一次股利：台積電 7.00000095、除息 12 月 10 日、發放 2027 年 1 月 7 日；環球晶 6、12 月 29 日、1 月 22 日；0050、鴻海無。站內由 FinMind 股利政策（TaiwanStockDividend）取公告日不晚於分析日、除息日在分析日之後的下一筆。FinMind 以除權息基準日標記日期，而基準日在除息日之後；夜間更新原本只抓過去 7 天的基準日，已公告、未除息的股利要到基準日才進站。逐檔查詢確認 FinMind 已收錄未來基準日的公告（台積電 11 月 25 日公告、基準日 12 月 16 日、現金 7.00000137、1 月 7 日發放；環球晶 11 月 3 日公告、基準日 1 月 4 日、現金 6、1 月 22 日發放），夜間更新改為同時抓未來 120 天的基準日（全市場每天一次請求）。金額先取到小數第六位（證交所列的 7.000001），再與股利序列同樣以單精度取九位有效數字，得 7.00000095；同一規則在 3 月的 6.00003573 得 6.00003576，與股利序列一致。除息日與發放日在原生是當日 11:59 UTC（台北 19:59，四個日期都是），站內照此標記。可見性依本站收到資料的時間，收到之前的分析日為 na；原生快照對每根 K 棒都給今日的下一次股利，歷史 K 棒的回溯值待驗證。12 月 7 日收盤後重抓一次（`pine-tv-taiwan-v6-future-events-20261207`），離除息日還有三天：台積電的股利與盈餘兩則記錄、7,861 根 K 棒的值，都和 12 月 4 日相同。12 月 8 日收盤後以 v6 探針（`testdata/pine-tv-taiwan-v6-future-dividends-20261208.pine`）在台積電、環球晶、鴻海與 0050 日 K 原生擷取，本站以同日快照重播，三個變數逐棒相同（`reports/pine-v6-probe-future-dividends.json`），三列移出待驗證清單。
- **待驗證：** 盈餘數值與新聞稿的差異、`earnings.standardized`（四位小數 EPS）與 `earnings.estimate`（分析師預估，無來源）不同；台灣 CPI、CPI 年增率與失業率有修訂值差異：站內取分析日前最新的主計總處版本（2021 年起差 279、20、585 根），改取第一次公布或改基期後第一次公布反而差更多，原生混用不同時點的版本，無法由公開版本推導；台灣 GDP 無來源。

財報探針以五份 v6 原稿讀取 `request.financial()` 的欄位與期間，在台積電、聯發科、鴻海、環球晶與中華電日 K 擷取原生輸出，站內回應由後端處理函式直讀資料庫保存為 `pine-site-taiwan-v6-financial-20261204-api.json`。從 2021 年 1 月 1 日起逐棒核對，台積電與聯發科都一致的有 41 列，五檔都一致的有 16 列；有值且一致的欄位台積電 49、聯發科 49、鴻海 56、中華電 41、環球晶 44 欄。

- **數值轉換：** TradingView 的新台幣金額等於精確金額換成百萬元的雙精度值再乘回一百萬；TTM 先精確加總四季再換算；非流動資產與負債是總額減流動，在百萬元下相減。站內一般路徑與推算欄位都照這個算法。
- **定義：** 不動產廠房設備淨額含使用權資產；少數股權是權益總額減歸屬母公司權益。兩檔 46 期全部符合。
- **比率與利潤率：** 原生值是原生分子、分母相除（利潤率再乘 100）後取 15 位有效數字。流動比率在 104 個季、年期全部符合；速動比率與三種利潤率約 97% 符合，其餘只差第 15 位的一個單位，原因未明。COGS_TO_REVENUE＝−銷貨成本÷營收，COST_OF_GOODS_EXCL_DEP_AMORT＝銷貨成本＋折舊＋攤銷。站內對沒有人工申報檔的股票以自己的欄位序列照此計算：聯發科流動比率與淨利率每根一致，速動比率只有 2025 年第四季差一個單位；毛利率、營業利益率與銷貨成本比率受 FactSet 銷貨成本重分類影響，待驗證。
- **人工申報檔以前的期間：** 台積電、鴻海、環球晶的人工申報檔沒有記載的期間與科目改讀 FinMind 財報；申報檔有記載的期間維持申報值（鴻海與環球晶的申報檔從 2022 年第一季起）。營收與淨利也照此補到 2019 年；比率、利潤率與稀釋淨利在沒有人工值的期間，由這些欄位推算。台積電 2019 年第四季至 2021 年第四季的原生營收和公司公告不同（例如 2021 年第一季原生 3,624.74 億、公告 3,624.10 億），屬 TradingView 的資料差異，站內維持公告值，這段營收與淨利率保留待驗證。
- **稀釋淨利：** 兩檔每期都等於歸屬母公司淨利，站內照此輸出。
- **近四季：** 四季中任何一季早於人工申報檔時，近四季改讀 FinMind，鴻海與環球晶 2022 年前三季的近四季淨利因此補上，五檔近四季淨利每根一致。有人工申報檔的公司，稀釋淨利的近四季等於最近四季稀釋淨利相加（兩檔原生每期都成立），站內照此計算。
- **研發費用：** FinMind 沒有營業費用細項，站內改從公開資訊觀測站逐家抓各季的 IFRS 財報頁（`twstock mops-income <代號|all> <起季> <迄季>`，季別寫成 2024Q3；沒有子公司的公司只有個別財報，資產總額和 FinMind 相符才採用，以前的季度用 `twstock mops-individual` 補），把綜合損益表各科目存為 MOPSIncomeStatement。排程系統每天 22:00 補抓 FinMind 季報已到站、尚未有觀測站損益表的股票與季別（工作類型 mops-income），空白頁一週後再查。`RESEARCH_AND_DEV` 取研究發展費用（科目 6300）：第一到第三季用單季欄，第四季用全年減前三季，近四季為四季相加；`RESEARCH_AND_DEVELOP_TO_REVENUE` 是研發費用除以營收乘 100、取 15 位有效數字。台積電、聯發科、鴻海、環球晶的研發費用全期一致；環球晶的季值也與其財報附註的研發費用相同。觀測站這頁沒有折舊攤銷的功能別附註，中華電的研發費用因 FactSet 把研發中的折舊攤銷移出而不同，見下一項。
- **其他待驗證：** 中華電的流動資產、非流動資產與流動比率和 FinMind 科目不同（FactSet 重分類），稀釋淨利也與淨利不同；鴻海與環球晶 2022 年以前的稀釋淨利季值（股本附註）與原生不同，2021 年第三、四季缺值；環球晶的年度稀釋淨利是年報數字，不等於四季相加，站內維持 na。
- **權益與股數：** 普通股權益是歸屬母公司權益（權益總額減非控制權益）減去特別股股本，權益資產比是歸屬母公司權益（不扣特別股）和資產總額換成百萬元後相除，每股淨值是普通股權益除以流通股數取 5 位小數，兩檔 32 季全部符合。流通股數是財報的普通股股本除以面額（取千股；和證交所當季最後交易日的已發行股數差不到千股時，用後者的精確股數），減去公司與子公司持有的股數。季末之後有配股、現金增資或分割時，股數乘上、每股淨值與每股盈餘除以一股變成的股數（12 月 27 日用 TradingView 核對 98 檔、2018 至 2026 年的季度）：
  - 一股變成 B(1＋配股率＋認購率)÷(B＋認購率×認購價) 股，B 是除權日前一天的收盤價，配股率是每股股票股利除以面額；認購價高於 B 的現金增資不算。連乘後取 8 位小數。除權日在季末之後就還原，和財報哪一天公布無關；每個值仍留在原本的日期，分析日之後才發生的事件不會提早用到。
  - 每股盈餘是單季淨利除以同一個股數，取 4 位小數；和觀測站財報公布的單季金額差超過進位時，用財報的金額（特別股股利、當季加權股數；台新新光金 2022 年第二季淨利除以股數是 0.204，財報是 0.17，原生也扣）。財報公布前已換算過分割或大額配股的，先換回當季的股數（矽力-KY 2022 年第二季 5.53 是一拆四之後的數字）。第四季只有全年金額，仍以淨利除以股數為主，有特別股時才用全年減前三季。17 檔、340 季裡和原生相同的有 233 季，九成差 0.7% 以內。
  - 近四季（TTM）是四個單季相加：17 檔的原生 578 個近四季有 540 個就是相加的結果，其餘是兩家金控 2025 年依 IFRS 17 重編的季度與台汽電一季。年度（FY）用年報金額，和淨利除以年底股數相符時取 4 位小數。340 個近四季的差距中位數 0.02%、九成 0.7% 以內；85 個年度中位數 0.01%。
  - 稀釋每股盈餘（`EARNINGS_PER_SHARE_DILUTED` 與 `EARNINGS_PER_SHARE`，後者原生就是稀釋的近四季）用觀測站財報公布的兩位小數推算：公布值低於基本時取公布值，相同時取基本，虧損時等於基本。單季差距中位數 0.05%、近四季 0.05%、年度 0.02%。沒有子公司的公司用個別財報（2026-12-31 起）；兩種財報頁都沒有的季度沒有稀釋值，維持 na。加權股數的精確值要財報附註，觀測站頁面沒有，所以不會逐位相同。
  - 沒有減資的 78 檔、1,512 季裡，每股淨值和 TradingView 差不到 0.1% 的從 660 季變成 1,275 季，差超過 1% 的從 721 季降到 128 季（多半是下面的特別股）；每股盈餘完全相同的從 102 季變成 987 季。
  - 減資也算一次事件，一股變成的股數就是保留比例，和預設還原價用同一個數（見「減資」一項），每股淨值才和股價對得起來。季末落在停牌期間、財報股本已經是減資後股數的季度，TradingView 會重複扣一次（中環 2022 年第三季顯示 921,588,592 股，實際換算是 980,413,495 股），站內不跟隨。
  - 1605、3311 的現金增資，TradingView 用的認購價和公告的不同，差 0.3%～1.6%。
  - 特別股股本取觀測站財報頁資產負債表的「特別股股本」（科目 3120，金融業 31103），存為 MOPSPreferredCapital：每晚的 mops-income 讀同一頁時一起保存，以前的季度用 `twstock mops-preferred <代號> <起季> <迄季>` 補。列為負債的特別股（科目 24500、2635）不在權益裡，不扣。TradingView 的 `PREFERRED_STOCK_CARRYING_VALUE` 也是這個金額（2026-12-31 核對富邦金、國泰金、台新新光金、台泥、中鋼、至上、裕融：2021 年第四季到 2026 年第三季的普通股權益逐季相同，只有三家金控的 2025 年第三季不同，原生用的是一年後依 IFRS 17 重編的數字，站內保留當時公布的）。原生沒有登錄凱基金、和潤、日盛台駿的特別股，中信金有幾季用發行金額、高雄銀有幾季是 0，站內一律照財報扣面額。
  待驗證：
  - 證交所股數自 2021 年 1 月起收錄全部股票，五檔核對股票另補到 2019 年 12 月，2021 年初的季報與年報股數因此有值；更早的其他股票仍為 na。
  - 原生股數的精度跟著財報的單位：台積電、中華電以千股，台半以百股，聯發科從 2025 年第三季起改為千股；2024 年第三、四季原生沿用前一年同季的股數。站內在股本與證交所股數相符時用精確股數，所以每股淨值有時差在第 5 位小數。
  - 台積電 2022 年第三季的原生權益、負債與 FinMind 公告值不同（相差約 89 億），其他季度一致。
  - 加權平均股數（`DILUTED_SHARES_OUTSTANDING` 等）需要財報附註（原生第四季的基本加權股數等於年底流通股數），FinMind 沒有，維持 na。
- **半年報（FH）：** 台積電 53 個 FH 欄位從 1994 年起每根都是 na；聯發科、鴻海、環球晶與台半的 FH 都停在多年前最後一份半年報（聯發科 2006 年、環球晶 2014 年），之後每根沿用。站內規則：半年中間那一季也有財報的期間不輸出 FH，只有半年申報的期間與已登錄的半年報檔案才有值。台積電 53 欄全部一致；聯發科、台半的舊半年報早於站內資料，保留待驗證。
- **營業費用中的折舊攤銷：** FactSet 把台灣公司列在營業費用的折舊與攤銷移入銷貨成本。只有財報附註「員工福利、折舊及攤銷費用依功能別彙總表」分得出這部分，觀測站 iXBRL 頁沒有標記，只在財報 PDF 裡。站內以 `twstock mops-function <代號|all> <起季> <迄季>` 從證交所電子資料查詢作業下載各季 IFRS 合併財報（無子公司者為個別財報），用 poppler 的 `pdftotext -raw` 轉文字，解析矩陣式（性質別×功能別，含另列營業外支出或繼續／停業單位的矩陣，後者取繼續營業單位）、分表式（每種性質一張表、各期一欄）與每期一表式（功能別為欄、各期依本季、去年同季、本年累計、去年累計的順序，pdftotext 會把期間標示排在表後）三類版面，每列須各欄相加等於合計才採用，存為 MOPSFunctionExpense。排程每天 22:30 補抓 FinMind 季報已到站、尚未讀到附註的股票與季別（工作類型 mops-function，2020 年起，最新季度優先）；讀不到的季度一週後再查。文件伺服器在短時間下載約 30 份後回「下載過量，請稍候!」（沒有 HTTP 標頭），所以每份間隔 20 秒、遇到時冷卻 10 分鐘，全市場回補約需兩週。
  - **定義：** 銷貨成本＝營業成本＋營業費用中的折舊與攤銷，毛利相應減少；銷管費用合計與營業費用（`SELL_GEN_ADMIN_EXP_TOTAL`、`OPERATING_EXPENSES`，含研發）＝營業費用−其中的折舊與攤銷；`SELL_GEN_ADMIN_EXP_OTHER` 再扣研發。中華電 2021 年起銷貨成本、毛利、毛利率、銷管合計與營業費用除讀不到附註的季度外逐棒一致；聯發科銷管合計 2020 年第一季至 2023 年第一季、各年第一季與 2025 年第一至第三季、2026 年逐季一致。
  - **沒有附註的季度：** 資誠簽證的季報（鴻海、長榮，抽樣的環泥、味全、東元、藍天）只列各性質合計、沒有功能別表，抽樣的福懋、廣豐亦同。2026 年第三季先讀的 350 份有 161 份讀不到；抽樣 9 份中台塑、統一、中石化是解析器未支援的版面，已補上（447751b4），其餘 6 份確實沒有功能別表，站內沿用營業成本與營業費用；鴻海的銷管合計 1,435 根中 1,256 根因此與原生一致，表示 FactSet 沒有附註時也不重分類。附註只列員工福利、沒有折舊（台積電）時無法判斷，該期為 na。
  - **待驗證：** 聯發科的投資性不動產折舊（2024 年第三季 18,892 千元）原生在部分季度移出營業成本與折舊（銷貨成本＝營業成本＋營業費用中的折舊攤銷−投資性不動產折舊），2023 年第二季至 2024 年第四季的第二到第四季與 2025 年第四季又留在銷管費用；中華電的投資性不動產折舊則留在折舊與營業成本。這是 FactSet 的歸類差異，站內不對齊，聯發科銷貨成本、毛利與毛利率逐季差這個金額。中華電 2020 年第三、四季、2021 年第三季、2022 年第四季的財報 PDF 中文字型沒有 Unicode 對照，抽不出文字，這些季度沿用營業成本與營業費用。中華電的研發費用、`SELL_GEN_ADMIN_EXP_OTHER` 與營業利益仍與原生不同。現金流量三大合計、營業利益與稅前淨利的其他差異同樣未能由 FinMind 科目重現。

**待驗證：最後一根的回收。** 最後一根若接在定期 `*.delete()` 之後，原生回收的門檻與回收後的數量會一起提高。在最後一根連續建立 14 條線實測，每 2 根刪一次時兩者都提高 4（上限 20 與 60 皆同）；每 6 根刪一到兩次時不變；前一根多刪一次時提高 1。歷史 K 棒不受影響，規則尚未確定，所以 `line.all`、`label.all`、`linefill.all`、`line.delete`、`label.delete` 與 `linefill.delete` 仍待驗證。影響範圍是最後一根仍保留的舊物件數量，最新的物件與其屬性一致。

#### 跨股 60 分鐘陣列與暖機

2026 年 12 月 3 日在 TradingView 的「Pine 相容性驗證」版面原樣執行一份 v6 腳本，讀回編輯器原稿，並匯出台積電（2330）、富邦 NASDAQ ETF（00662）及同泰（3321）各九種週期的 Pine Logs。三檔各重取一次日線，共保留 30 個 CSV。三組日線重測共有 4,291 根已收 K 棒，兩次的逐棒行情與腳本輸出均一致。盤中更新另存於原始日誌。[原稿、圖表設定及原生檔案索引](../testdata/pine-tv-taiwan-hourly-arrays-20261203.json) · [原生 Pine Logs](../testdata/pine-tv-taiwan-hourly-arrays-20261203-logs.json.gz)

本站在個股頁貼上同一份原稿，分析日選為 2026 年 12 月 2 日。日線從 2021 年起雙方實際收錄的第一根可比行情開始，台積電為 8 月 2 日。分鐘資料在這批快照中較晚才開始收錄。對每根主圖 K 棒，先以兩邊獨立取得的來源商品 60 分 K 核對時段、價量與暖機，再核對 `request.security_lower_tf()` 的陣列順序、開收盤時間、開高低收量、前收與三棒均線。三檔合計有 44 組非空陣列和 21 組空陣列逐欄一致。另外，主圖小於 60 分鐘且指定 `ignore_invalid_timeframe=true` 時，8,723 根同輸入 K 棒均得到原生的缺值。週 K 與月 K 的完整陣列仍缺少相同來源行情或完整區間。執行 `node web/scripts/pine-hourly-arrays.mjs` 可重算逐棒報告。[本站個股頁重播](../testdata/pine-site-taiwan-hourly-arrays-20261203-workspace.json.gz) · [逐項結果與待驗證日期](../reports/pine-taiwan-hourly-arrays.json)

#### 從 2021 年起核對跨股行情與滑價成交

在已登入的 TradingView 台股版面，切換台積電與同泰的日、週、月及六種分鐘 K，讓版面上的三支 v6 腳本重新計算。2026 年 12 月 3 日盤中共匯出 80 份 Pine Logs 與策略成交 CSV，含兩檔股票的日 K 複測。這次依圖上名稱、日誌欄位與先前封存的原稿對應，編輯器當下的三份原始碼仍待重新讀回核對。[原稿索引與圖表設定](../testdata/pine-tv-taiwan-cross-market-fills-20261203.json) · [每次匯出的原檔](../testdata/pine-tv-taiwan-cross-market-fills-20261203-exports.json.gz)

本站在個股頁原樣套用三份封存原稿，分析日固定為 2026 年 12 月 2 日，共重播 54 次。這批快照中，台積電與同泰的日 K 均從 2021 年 8 月 2 日開始。主圖先核對開收盤時間及開高低收量。跨股請求另核對來源交易時段與暖機 K 棒。27,120 筆富邦 NASDAQ ETF 的日、週、月請求結果和 220 筆台積電、環球晶的月線請求結果吻合，涵蓋四種 `gaps` 與 `lookahead` 組合。策略有 71 根 K 棒可從第一筆委託起確認行情一致，這些棒的部位與損益均吻合，另核對了 14 筆平倉明細。[本站四檔商品的資料快照](../testdata/pine-site-taiwan-cross-market-fills-20261203-inputs.json.gz) · [個股頁重播紀錄](../testdata/pine-site-taiwan-cross-market-fills-20261203-workspace.json.gz)

在兩檔股票的日圖上，11 月 30 日、12 月 1 日與 12 月 2 日三根 K 棒的主圖價量前後一致，但兩次原生匯出的 ETF 請求結果不同。例如台積電 11 月 30 日讀到的 ETF 週收盤價，一次為 23.02，另一次為 23.07。這三天的受影響輸出保留待驗證。這批原稿在小於 60 分鐘的主圖請求 60 分資料時，有 2,094 筆回傳與原生一致的缺值。這次匯出的非空陣列都缺少可獨立核對的完整來源行情。從專案根目錄執行 `node web/scripts/pine-cross-market-fills.mjs` 可重算各項結果及日期範圍。[逐棒比對與兩次原生輸出的差異](../reports/pine-taiwan-cross-market-fills.json)

另以台積電 2025 年 9 月 1 日至 2026 年 11 月 26 日的 300 根日 K 核對 12 個 v6 常數，涵蓋交易時段、價格還原、股利、盈餘與拆股欄位。原稿將常數的字串值寫進圖例標題。12 個標題、各棒對應的繪圖值及成交量共 3,900 筆輸出均與原生 CSV 相符。個股頁的資料視窗也顯示了截止日相同的 13 組標題及數值。相容清單將這 12 個常數字串值列為通過，各公司的實際事件與財報數值另依其資料來源逐項驗收。[原生圖表與 v6 原稿](../testdata/pine-tv-taiwan-field-selectors-20261127.json) · [本次 v6 常數重播](../reports/pine-taiwan-field-selectors-v6-20261203.json)

#### v6 策略群組委託與逐筆平倉

在 TradingView「Pine 相容性驗證」版面，將同一份策略原稿套用到台積電與同泰的日、週、月及六種分鐘 K，分析日為 2026 年 12 月 2 日。每張圖都保留 Pine Logs 和策略測試器的逐筆成交 CSV。兩檔股票再次匯出的日線日誌及成交表均與首次匯出逐位元組相同，共保留 40 份匯出。[原稿、圖表設定與匯出索引](../testdata/pine-tv-taiwan-oca-fills-20261203.json)

在台積電日 K，策略於 2025 年 4 月 9 日取消委託 C，與它同屬 `strategy.oca.cancel` 群組的限價單 B 也隨之取消。修正前，本站在 4 月 10 日把 B 的 4 股以 865 元成交。修正後，當天收盤仍持有均價 850 元的 4 股，隔日以 850 元平倉，與 TradingView 的委託訊號、日期、價格及損益相同。同一原稿也核對了取消前 B 已成交、另一張委託先以市價成交，以及 `strategy.oca.reduce`、`strategy.oca.none` 下 B 留在市場的情形。[原生成交 CSV 與逐棒日誌](../testdata/pine-tv-taiwan-oca-fills-20261203-exports.json.gz)

先使用另一份較高精度的原生價量匯出，核對兩邊的開收盤時間、開高低收與成交量，再從每次策略清除委託及部位的起點核對到當棒。15,991 筆原生日誌中有 7,816 根 K 棒具備完整相同輸入。修正前有 14 根逐棒輸出、8 根的成交明細出現差異。修正後，7,816 根的部位與損益，以及 2,723 筆平倉的方向、訊號、時間、價格、數量、損益、手續費及最大有利與不利變動均吻合。台積電日線從本站 2021 年 8 月 2 日第一根可比行情起算，隔日具備可核對的策略起始狀態。逐棒報告另列同泰還原行情差異及起點不完整的分鐘 K，同泰 30 分與 60 分 K 本次可核對的完整策略區間為零。[逐棒結果與待驗證區間](../reports/pine-taiwan-oca-fills.json)

在專案根目錄執行 `node web/scripts/pine-oca-fills.mjs` 可從保留的原始資料重算報告。取消不存在的委託 ID、成交前取消且另有其他群組同時掛單，以及盤中逐筆更新的組合仍待原生輸出。[本站修正後個股頁紀錄](../testdata/pine-site-taiwan-oca-fills-20261203-workspace.json.gz)

#### v6 顏色常數、透明度與漸層

在已登入的 TradingView「Pine 相容性驗證」版面原樣執行四份 v6 腳本。以 2026 年 12 月 2 日為分析日，台積電及同泰各有日、週、月及六種分鐘 K 的原生輸出。另在日圖及一分鐘圖測量顏色分量、256 種透明度位元組，以及漸層兩端與中間值。共保存 35 份 Pine Logs，其中七份重測與初次匯出逐位元組相同。[原稿、圖表設定與匯出索引](../testdata/pine-tv-taiwan-color-channels-20261203.json)

從本站個股頁套用同一份原稿。10,245 根已收棒的主圖 K，其開收盤時間、開高低收與成交量均能逐欄對上。17 個具名顏色、缺值顏色、含小數透明度的顏色與依當棒價位繪製的漸層均與原生輸出相同。台積電日 K 的第一根可比棒為 2021 年 8 月 2 日，本次分鐘資料從 2026 年 11 月 3 日起取樣。報告逐圖列出僅一方收錄、行情不同及尚未收棒的日期。[逐棒結果及待驗證區間](../reports/pine-taiwan-color-channels.json)

在相同末棒條件下另核對 13,180 筆邊界輸出。修正了迴圈索引作為逐棒變數時的小數透明度、半個位元組附近的取整、常數缺值和逐棒缺值的回傳，以及帶透明度的漸層插值。例如 90% 透明度的原生 alpha 位元組為 25。這些邊界及逐棒案例原有 5,265 筆日誌不同，修正後全數相符。可在專案根目錄執行 `node web/scripts/pine-color-channels.mjs` 重算。清單列入 17 個具名顏色，相關函式仍記錄已驗證的參數與範圍。[修正前的個股頁輸出](../testdata/pine-site-taiwan-color-channels-20261203-workspace-before.json.gz) · [修正後的個股頁輸出](../testdata/pine-site-taiwan-color-channels-20261203-workspace.json.gz)

另在台積電 442 根日 K 及 58 根 60 分 K 上，重播 TradingView 匯出的具名顏色腳本，核對圖例與繪圖的 8,500 個色碼。新版也已重播既有半年報與股東權益腳本，兩份逐棒報告及兩份個股頁紀錄的數值、缺值位置與日期均與上版相同。[具名顏色與圖例](../reports/pine-taiwan-named-palette-20261203.json) · [財報重播紀錄](../testdata/pine-site-taiwan-color-channels-20261203-financial-regressions.json.gz)

#### v6 成交分鐘、跨股一分鐘陣列與主圖代號

以 2026 年 12 月 2 日為分析日，在已登入的「Pine 相容性驗證」版面以台積電及同泰為主圖，分別匯出九種週期與重測日線，共 20 份 Pine Logs。原稿逐根記錄主圖及兩檔股票的一分鐘成交時間、開高低收與股數。本次分鐘來源核對 11 月 3 日至 12 月 2 日，本站兩檔股票的分鐘來源各從實際收錄日開始。[原稿與匯出索引](../testdata/pine-tv-taiwan-trade-minutes-20261203.json)

同泰在 12 月 2 日 13:17 成交 3,000 股。13:18 至 13:24 的七組本站採樣，每分鐘各取得六筆報價，累計成交量一直是 136,000 股。修正後，這些快照仍可辨認取樣是否中斷，只用有成交或成交狀況未明的分鐘產生連續交易 K 線。此次快照中有 3,790 根僅含報價的分鐘移出成交圖，32 根成交量不明的分鐘保留缺值。同泰 1、5、10 分 K 的末棒分別開於 13:17、13:15、13:10，均與 TradingView 相同。當天另一筆 8,000 股在原生資料屬於 13:15，本站於 13:16 取樣到。缺少原始成交時間的兩分鐘列為待驗證。[收盤日逐棒結果及不一致的時段](../reports/pine-taiwan-trade-minutes.json)

兩檔股票在本站「進階分析」選取與原生相同的主圖代號並原樣套用腳本。以另一份原生一分鐘圖及本站資料核對完整輸入後，9,370 個 `request.security_lower_tf()` 陣列逐棒吻合，其中 2,833 個為空陣列，其餘共含 19,158 根分鐘棒。日、週、月圖的完整分鐘輸入仍有差異。另以原先的跨股週均線腳本重播，7,047 根可比分鐘 K 上的 48,935 個請求結果相符。[本站個股頁回放](../testdata/pine-site-taiwan-trade-minutes-20261203-workspace.json.gz) · [跨股週均線回放](../testdata/pine-site-taiwan-trade-minutes-20261203-closed-workspace.json.gz)

台積電另有 16 份 v6 原稿，分別對 `request.security()` 與 `request.security_lower_tf()` 使用空代號、`syminfo.tickerid` 或明確的交易所代號。原生延遲行情圖宣告計算 13 根、請求 17 根時，明寫 `TWSE:2330` 會得到 13 根主圖 K，明寫 `TWSE_DLY:2330` 會得到 17 根。日圖和一分鐘圖共保存 34 份匯出，兩次重測均逐位元組相同。本站可核對的 458 筆完整日誌相符。從專案根目錄執行 `node web/scripts/pine-trade-minutes.mjs` 可重算結果。[16 份原稿與原生逐棒索引](../testdata/pine-tv-taiwan-minute-request-depth-20261203.json)

使用修正後的分鐘行情重新執行跨月與動量腳本。0050 在 11 月 27 日、12 月 1 日和 12 月 2 日的 09:01 都只取得零成交量報價。重播這三天後，跨月腳本有 12,414 筆相同輸入的輸出與原生一致。動量案例另有 8,040 筆在相同輸入下吻合。[跨月逐棒報告](../reports/pine-taiwan-minute-evidence.json) · [動量逐棒報告](../reports/pine-taiwan-momentum.json)

#### v6 收盤後的跨股資料視窗與元組缺值

以 2026 年 12 月 2 日為分析日，在 TradingView 收盤後的台積電與同泰圖表執行同一份原稿。指標在同泰日線、同泰未還原與拆股還原週線，以及台積電週線內計算首棒、棒數、開收盤時間、收盤價與 20 棒均線。同泰週線另輸出四種 `gaps`、`lookahead` 組合。兩檔股票各匯出九種週期，兩次日線重測的原始 CSV 均相同。共保存 57,611 根原生 K 棒的輸出。[原稿與 20 份匯出索引](../testdata/pine-tv-taiwan-closed-windows-20261203.json)

在本站個股頁原樣套用後，6,393 根分鐘 K 的當棒時間與價量、前棒起訖時間、主圖計算終點，以及各請求用到的來源時間與收盤價都可核對。這些 K 棒上共有 44,425 筆已收棒的請求結果，其中 37,109 筆的函式元組含字串缺值。引擎修正前輸出 `NaN`，修正後的空字串與原生輸出一致，數值欄仍依原稿輸出 `NaN`。日、週、月主圖另有 5,264 筆具備相同 20 根來源 K 棒的均線讀值吻合。這兩檔股票在本站的日線始於 2021 年 8 月 2 日，原生引擎較早起算的棒數保留待驗證。[逐棒報告與各項涵蓋日期](../reports/pine-taiwan-closed-windows.json)

這份修正前的快照在同泰 12 月 2 日的 1、5、10 分 K 記錄到不同的計算終點。一分鐘圖上的原生末棒開於 13:17，當時本站納入的最後一筆報價開於 13:24。12 月 2 日當時尚未收盤的週 K、月 K 也保留在匯出中。同泰還原行情所需的公司事件已核對至當日，依據證交所的除權息、減資及面額變更三份報表。從專案根目錄執行 `node scripts/collect-pine-equity-followup.cjs` 可檢查事件涵蓋範圍，`node web/scripts/pine-closed-windows.mjs` 可重算當次結果。[證交所原始報表存檔](../testdata/pine-official-taiwan-equity-followup-20261202.json.gz) · [本站行情快照](../testdata/pine-site-taiwan-closed-windows-20261203-inputs.json.gz)

#### v6 分鐘圖回放的資料起點與 20 週均線

在 TradingView 的「Pine 相容性驗證」版面，將日線回放設為台灣時間 2026 年 11 月 25 日零時，對應本站選定的 11 月 24 日分析日。台積電與同泰各核對日、週、月及六種分鐘 K。原本的跨股均線原稿與新增的首末棒診斷各匯出 20 份 Pine Logs，兩份原稿在兩檔股票上重複匯出的日 K 都逐位元組相同。原稿的交易日範圍從 2021 年 1 月 1 日起算。[原稿、圖表設定與原生 CSV 索引](../testdata/pine-tv-taiwan-week-replay-20261203.json)

在 60 分 K 上，台積電有 64 根、同泰有 13 根的主圖時間與價量相同，均線用到的 20 根來源週棒也逐一對上開收盤時間與收盤價。這 77 根上，台積電均線、同泰未還原均線及同泰拆股還原均線共 231 筆皆與 TradingView 一致。台積電 1 分 K 另有兩根已收棒，各自核對三個應為空字串的週線請求。修正後，多行函式回傳字串時的六個缺值都符合原生輸出。兩份原稿也已從個股頁貼上並套用到 18 張圖表。[逐棒比對與待驗證日期](../reports/pine-taiwan-week-replay.json) · [個股頁驗證紀錄](../testdata/pine-site-taiwan-week-replay-20261203-workspace.json)

兩邊的 60 分 K 主圖都在 11 月 24 日收盤，但宣告計算 4,500 棒時，TradingView 回放的來源週線從 6 月 8 日開始，本站從 6 月 1 日開始。受這一週影響的暖機數值保留待驗證。同泰 1 分 K 的最後一棒在 TradingView 從 13:06 開始，本站最後一筆採樣從 13:24 開始。回放中的最後一棒也由 TradingView 標記為尚未確認。報告保留這些差異，並逐棒列出具備相同輸入的範圍。[首末棒診斷原稿](../testdata/pine-tv-taiwan-request-bounds-20261203.pine)

從專案根目錄執行 `node web/scripts/pine-week-replay.mjs` 可重算這批結果。

#### v6 跨股 20 週均線、復牌與字串缺值

在台積電（2330）及同泰（3321）圖表執行同一份 v6 原稿，資料核對截止日為 2026 年 11 月 24 日。兩檔股票各有日、週、月及六種分鐘 K 的原生輸出，各自再次匯出的日 K 與第一次逐位元組相同。本站個股頁在 18 張圖表原樣套用腳本，留下 14,375 根主圖 K 棒的輸出。[原稿、圖表設定與 20 次匯出](../testdata/pine-tv-taiwan-adjusted-weeks-20261203.json) · [本站個股頁紀錄](../testdata/pine-site-taiwan-adjusted-weeks-20261203-workspace.json.gz)

本站兩檔股票的日 K 均從 2021 年 8 月 2 日開始。台積電日圖上，第一筆具備相同 20 根已收週 K 的均線落在 2021 年 12 月 17 日，其後至截止日共 1,195 根逐棒吻合。在兩檔股票的日、週、月主圖核對主圖價量與來源週線後，台積電均線共 1,800 根、同泰未還原均線 1,412 根、同泰拆股還原均線 378 根符合相同輸入條件，均線值皆一致。報告逐一記錄超出本站收錄期、暖機不足及來源價格不同的日期。分鐘圖匯出與本站固定分析日的計算終點不同，受 `calc_bars_count` 影響的均線保留待驗證。[本站資料快照](../testdata/pine-site-taiwan-adjusted-weeks-20261203-inputs.json.gz) · [逐棒結果與日期範圍](../reports/pine-taiwan-adjusted-weeks.json)

同泰 2023 年 8 月 31 日復牌。`gaps_on` 配合 `lookahead_off` 在復牌首根日 K 送出 8 月 21 日該週的來源時間與 20 週均線 `6.6225`。修正前，本站的時間、數值與繪圖點均為缺值。復牌前後的交易時間和這 20 根未還原週收盤價均可獨立核對，當天主圖的還原價量差異另行保留。另在兩檔股票的一分鐘圖核對兩個傳回字串的週線請求，具備相同主圖價量的 5,870 個缺值均已逐字顯示為空字串。[修正前重播](../testdata/pine-site-taiwan-adjusted-weeks-20261203-before.json.gz) · [修正後重播](../testdata/pine-site-taiwan-adjusted-weeks-20261203-after.json.gz)

從專案根目錄執行 `node web/scripts/pine-adjusted-weeks.mjs` 可用留存的原生與本站紀錄重算本批結果。

#### v6 集合迴圈與陣列寫入

在台積電圖表原樣執行六份 v6 原稿，分析日期為 2026 年 12 月 2 日。五份有逐棒輸出，各自匯出九種週期，並再次匯出日 K。第六份在第一根棒的第 7 行觸發 `RE10045`，九種週期及重測的日 K 都顯示相同的越界診斷。這批原生日 K 從 2021 年 1 月 4 日開始，留存的本站日 K 從 8 月 2 日開始。[原稿、圖表設定及原生輸出索引](../testdata/pine-tv-taiwan-collection-loops-20261203.json)

在 2021 年 1 月 4 日的原生行情上，當棒建立的陣列若只在 `for…in` 迴圈中寫入，寫入結果沒有被讀取，TradingView 的合計是 15,526。在迴圈後額外輸出陣列長度，同一天的合計變為 16,610。使用相同輸入的本站引擎已重現這兩種結果，也核對了透過別名讀回、取用 `pop()` 回傳值、矩陣與映射的迭代順序。[TradingView 原生 Pine Logs](../testdata/pine-tv-taiwan-collection-loops-20261203-logs.json.gz)

五份原稿在原生 K 棒上重播共 55,450 根，1,134,264 個欄位及繪圖值吻合。實際從個股頁貼入，在九種週期共有 17,504 根的開收時間及開高低收量與原生相同，356,670 個可比讀值的差異由 56,216 降至零。另有 37,144 根缺少對應區間、802 根的輸入不同，均保留待驗證。以上根數按原稿計，每份原稿重複匯出的日 K 只計一次。[逐棒對照](../reports/pine-taiwan-collection-loops.json) · [個股頁結果及診斷](../reports/pine-taiwan-collection-loops-workspace.json) · [修正前輸出](../testdata/pine-site-taiwan-collection-loops-20261203-before.json.gz)

#### v6 自訂方法與內建方法的多載

2026 年 12 月 3 日在「Pine 相容性驗證」版面的台積電圖表執行三份方法多載原稿，分析日為 12 月 2 日。每份原稿在日、週、月和六種分鐘 K 各執行一次，再重複匯出日 K。30 份原生 CSV 都已保留，每份原稿的兩次日線匯出逐位元組相同。三份原稿分別核對自訂物件與陣列接收者、同名的內建與自訂方法，以及透過無型別參數呼叫整數和浮點陣列的方法。[三份原稿、圖表設定與匯出索引](../testdata/pine-tv-taiwan-method-dispatch-20261203.json) · [TradingView 方法多載規格](https://www.tradingview.com/pine-script-docs/language/methods/#method-overloading)

例如 11 月 3 日台積電日 K 開盤 2,300 元、收盤 2,295 元。當陣列包含這兩個價格，自訂 `get` 只接受字串時，`prices.get(1)` 回傳內建方法的 2,295。另一份原稿將自訂參數宣告為浮點，呼叫 `prices.get(1)` 時自訂方法接受該整數並回傳 2,301.5，`array.get(prices, 1)` 則回傳 2,295。本站現在依接收者與引數的宣告型別選擇方法，也保留點號呼叫、一般函式呼叫及具名、預設引數的結果。[原生 Pine Logs](../testdata/pine-tv-taiwan-method-dispatch-20261203-logs.json.gz)

使用原生 K 棒重播，三份腳本共 642 根、10,914 個讀值，差異由 1,540 個降至零。以本站行情從實際個股頁原樣套用三份腳本，有 565 根的開收時間與開高低收量都與原生相同，9,605 個可比讀值的差異由 1,359 個降至零。其餘 77 根的價量差異按腳本及日期保存。這些棒數按每份原稿分別計算。同一版引擎也重跑了先前五份函式原稿，逐棒結果及個股頁日誌與前版相同。[修正前的差異](../testdata/pine-site-taiwan-method-dispatch-20261203-before.json.gz) · [修正後逐棒重播](../reports/pine-taiwan-method-dispatch.json) · [個股頁實測](../reports/pine-taiwan-method-dispatch-workspace.json)

新版引擎另重跑鴻海、環球晶半年報與鴻海權益的原稿，並從已登入的個股頁重新取得 API 讀值、繪圖與執行結果。四份報告逐項重現先前的觀測結果，包括原有的缺值及待核對紀錄。[財報回歸逐項結果](../testdata/pine-site-taiwan-method-dispatch-20261203-financial-regressions.json.gz)

可用 `node --experimental-strip-types web/tests/browser/pine-taiwan-function-overloads.cjs web/dist/pine-method-stage tmp/pine-methods.json methods` 在建好的開發版重播此批原稿。

#### v6 自訂函式的呼叫歷史與多載

2026 年 12 月 3 日在「Pine 相容性驗證」版面的台積電圖表執行五份原稿，固定分析日為 12 月 2 日。日、週、月與六種分鐘 K 共取得 45 組結果，五份原稿各自重複匯出的日線 CSV 都與第一次逐位元組相同。兩份原稿核對巢狀函式、條件呼叫和同一根 K 棒內重複呼叫的歷史值。另三份讓同名函式依布林、字串和數值選擇多載，涵蓋函式回傳、元組解構與未宣告參數型別的包裝函式。修正前這三份原稿在本站的九種週期都無法編譯。[原稿、原生匯出與各次時間範圍](../testdata/pine-tv-taiwan-function-history-20261203.json) · [修正前的 27 組編譯結果](../testdata/pine-site-taiwan-function-history-20261203-before.json.gz)

使用匯出所附的價量重播，30,678 個讀值逐棒相符。再以本站行情從個股頁套用原稿，函式歷史的兩份原稿各有 107 根從計算首棒起輸入全部相同，另三份只依賴當棒價量，各有 188 根可比。五份原稿合計有 778 根可比、19,408 個相符讀值，包含繪圖、缺值及首個有效值的位置。其餘 292 根因當棒或較早的輸入不同而保留待驗證。此處按每份腳本各自計算棒數。兩份歷史原稿在 1 分與 5 分週期都缺少相同的第一根輸入。[逐棒結果](../reports/pine-taiwan-function-overloads.json) · [個股頁重播](../reports/pine-taiwan-function-overloads-workspace.json)

固定一小時週期後再交替執行兩份相同原稿，共保留三次匯出。函式歷史原稿的兩次匯出都與首份相同。多載原稿在 12 月 1 日 09:00 的收盤價由首次匯出的 2,295 變為 2,300，09:00、10:00 與 11:00 的成交量也不同。同一份原稿的九個輸出中，只有 09:00 透過 `identity(close)` 傳入的數值隨輸入改變。兩份原生結果均已重播。第二份的 24 根 K 棒以原生價量核對 408 個讀值，以本站相同價量的 20 根核對 340 個讀值，全部吻合。[三次小時線匯出](../testdata/pine-tv-taiwan-function-history-20261203-hourly.json) · [逐次讀值與本站價量差異](../reports/pine-taiwan-function-overloads.json)

#### v6 跨股半年報的歷史資料

2026 年 12 月 2 日，在 TradingView 的台積電圖表上原樣執行 36 個 `request.financial()` 請求。原稿分別讀取鴻海與環球晶的九個半年報欄位，各測一次 `gaps_on` 與 `gaps_off`。日、週、月及六種分鐘 K 共取得 10,051 筆不重複的 Pine Logs。7,858 根日 K 中，鴻海有六根、環球晶有兩根出現半年報數值更新。重複匯出的日線及月線日誌均逐位元組相同。[原稿](../testdata/pine-tv-taiwan-half-year-balances-20261202.pine) · [圖表設定、時間範圍與各次匯出紀錄](../testdata/pine-tv-taiwan-half-year-balances-20261202.json) · [原生 CSV](../testdata/pine-tv-taiwan-half-year-balances-20261202-exports.json.gz)

本站的半年報資料請求已接入公開資訊觀測站八份原始合併財報。環球晶 2014 年兩期的存貨包含預付材料款。鴻海 2005 年底採當年的原報，2006 年 6 月底的比較欄則隨 2007 年半年報重編。固定分析日只讀取當時已公開的版本。後端測試已逐份核對各申報日前一天與當天，也核對重編、本站已有資料和自訂資料集的優先順序。[申報時間、原檔雜湊與報表科目](../testdata/pine-twse-taiwan-half-year-filings-20261202.json) · [本站快照與回歸紀錄](../testdata/pine-site-taiwan-half-year-balances-20261202.json) · [證交所財報電子書](https://doc.twse.com.tw/server-java/t57sb01)

另一份 v6 原稿將每種週期的計算範圍設為 24 根，日線三次原生匯出完全相同。九種週期合計 216 根，當中 188 根已收棒且本站價量、開收時間與索引完全相同。這些 K 棒產生 6,768 筆可比對讀值。接入歷史財報前有 5,094 筆相符，使用財報表面金額後有 6,489 筆，依附註換算資產總額後有 6,582 筆。核對鴻海 2007 年底轉換權的分類後，**6,768 筆全部相符**。鴻海與環球晶的九個欄位，每檔、每欄各有 376 筆可比對的讀值。其餘 28 根包含 26 根價量差異及 2 根當時仍形成中的週、月 K。[24 棒原稿與原生日誌](../testdata/pine-tv-taiwan-half-year-window-20261202.json) · [換算前的回應、逐棒與個股頁紀錄](../testdata/pine-site-taiwan-half-year-balances-20261202-as-filed.json.gz) · [調整轉換權前的回應與重播](../testdata/pine-site-taiwan-half-year-balances-20261202-tax-basis.json.gz) · [換算後逐棒與繪圖結果](../reports/pine-taiwan-half-year-balances.json)

長期原稿的台積電日線始於 1994 年，本站這份獨立行情始於 2021 年 8 月 2 日。改用證交所期末交易日和財報來源的開盤時間後，以 TradingView 原生價量重播，7,858 根日 K、1,661 根週 K、388 根月 K 的 356,652 筆財報讀值均吻合。修正前在週線與月線各有 27 筆差異。這份本站日線的數值驗收從 2021 年 8 月 2 日開始。原稿涉及 `bar_index`，期間內仍需核對兩邊的計算起點。[逐棒結果](../reports/pine-taiwan-half-year-balances.json) · [修正前的實測結果](../testdata/pine-site-taiwan-fh-source-calendar-20261203-before.json.gz)

在實際個股頁以固定分析日開啟「進階分析」後，原稿經本站後端讀取的 18 組財報回應均與保存的快照一致。台積電日、週、月圖上的鴻海及環球晶流動比率，六個圖例讀值均與原生輸出相符。本站主圖識別字為 `TWSE:2330`，原生匯出使用 `TWSE_DLY:2330`。本例的財報請求在原稿內指定商品，日誌保留兩邊各自的主圖識別字。[個股頁核對紀錄](../reports/pine-taiwan-half-year-workspace.json)

在同一個 TradingView 版面另以 v6 原稿讀取 19 個資產負債表欄位，匯出日、週、月與第二次日線的原生 Pine Logs。兩次日線檔案完全相同。鴻海 2006 年底、2007 年中與年底的財報附註將非流動遞延所得稅資產與負債互抵。三期的資產分別為 504,764、1,026,854 與 1,073,801 千元，與原生日誌逐期相符。本站用同一份申報的負債總額減淨額還原這筆資產，加回表列資產總額並用於權益資產比的分母。2008 年兩份申報的比較欄也與 2007 年原報合計相同。[四次原生匯出及原稿](../testdata/pine-tv-taiwan-half-year-components-20261203.json) · [三期申報、附註頁次與各項金額](../testdata/pine-twse-honhai-half-year-tax-notes-20261203.json) · [隔年申報的比較欄](../testdata/pine-twse-honhai-comparatives-20261203.json)

另以 v6 原稿讀取鴻海 19 個權益、負債及資產欄位，分別匯出日、週、月及第二次日線的 Pine Logs。四份匯出均可核對三期財報的長期負債與歸屬母公司權益。2007 年底，兩個原生長期負債欄位均為 29,987,562 千元，等於財報表列長期負債 28,792,362 千元加上「資本公積－認股權」1,195,200 千元。本站按此分類換算後，權益總額為 382,309,492 千元，歸屬母公司權益為 349,495,451 千元。2006 年底與 2007 年中雖也列有相同金額的認股權，原生長期負債與兩期財報表列金額一致，因此這兩期直接使用表列權益。[原稿、四次匯出與欄位順序](../testdata/pine-tv-taiwan-honhai-equity-accounts-20261203.json) · [原生 CSV](../testdata/pine-tv-taiwan-honhai-equity-accounts-20261203-logs.json.gz) · [三份財報的科目、頁次與金額](../testdata/pine-twse-honhai-convertible-bond-20261203.json)

同一份 19 欄原稿第一次貼入本站個股頁時，四欄各回傳六期，五欄回傳空序列，十欄回報缺少資料對應。補入鴻海六份合併財報的會計科目與重編比較欄後，19 欄均能由個股頁執行。2006 年底的普通股股本、資本公積、實收資本、保留盈餘與庫藏股在原生 `gaps_on` 回傳 `na`，`gaps_off` 沿用上一期。這五欄各有五次更新，其餘十四欄各有六次。個股頁上原稿繪出的權益總額為 382,309,492,000 元，資本公積為 20,221,815,000 元，與原生月線最後一筆一致。[第一次執行的診斷](../reports/pine-taiwan-honhai-equity-accounts.json) · [申報科目、單位及原始文件識別](../internal/httpapi/pine_half_year_accounts.json) · [個股頁實際讀值與回應](../reports/pine-taiwan-honhai-equity-workspace.json)

鴻海 19 欄原稿於 12 月 3 日在同一版面重新執行。日、週、月三份原生匯出與前次逐位元組相同。以各自完整的原生價量重播，六期更新在三種週期的位置均相符，共 684 筆讀值，兩條曲線也吻合。另一份 24 棒原稿涵蓋九種週期，其中 188 根已收棒且本站價量與索引相同，7,144 筆讀值全數相符。另有 26 根價量不同，2 根在匯出時仍形成中。[原稿與歷史更新](../testdata/pine-tv-taiwan-honhai-equity-accounts-20261203.json) · [24 棒原稿與匯出](../testdata/pine-tv-taiwan-honhai-equity-window-20261203.json) · [逐棒比對與排除原因](../reports/pine-taiwan-honhai-equity-window.json)

2005 年底的鴻海權益在 12 月 30 日更新，鴻海日圖當天收到數值。台積電的原生匯出缺少當天的日 K，日圖在隔年 1 月 2 日收到同一筆更新，週線與月線則仍落在 12 月。本站以財報來源的時間和各圖前一次收棒時間處理這個差異。兩個分析日期的實際後端回應都已核對鴻海 24 欄、環球晶 9 欄，共 157 筆不同資料的起訖時間及數值。期間末交易日另以證交所加權指數日報核對。固定分析日仍以實際申報時間決定可讀的財報版本。[TradingView 原稿、圖表設定與匯出](../testdata/pine-tv-taiwan-fh-source-calendar-20261203.json) · [證交所歷史交易日](../testdata/pine-twse-taiwan-fh-sessions-20261203.json) · [本站財報回應](../testdata/pine-site-taiwan-fh-source-calendar-20261203.json)

用 `request.security()` 直接讀取鴻海半年報權益總額與環球晶流動比率的 v6 原稿，已在台積電日、週、月與六種分鐘 K 各取得 24 根 K 棒的原生日誌。兩個來源合計 432 筆，保留來源時間、前值、兩期均值與四種 `gaps`／`lookahead` 設定。這 216 根主圖 K 棒中，189 根已收棒且本站開收時間、開高低收與成交量相符，25 根價量有差異，2 根在匯出時仍形成中。本站開發版已用相同原稿重播，189 根可比 K 棒的 4,914 個檢查值全部相符，其中包括前值、兩期均線、四種合併設定與兩條圖表序列。[v6 原稿](../testdata/pine-tv-taiwan-filed-source-20261203-window.pine) · [各週期匯出、相符日期與差異欄位](../testdata/pine-tv-taiwan-filed-source-20261203.json) · [原生 Pine Logs](../testdata/pine-tv-taiwan-filed-source-20261203-logs.json.gz)

從個股頁貼上同一份原稿，日 K 的 24 根、週 K 與月 K 各 23 根已收棒資料，共 1,680 個財報讀值與原生日誌相符。舊版曾在讀取 `FUND:TWSE;2317;TOTAL_EQUITY_FH` 時把欄位誤判成圖表樣式。修正後，程式會讀取選定分析日的本站財報，再依來源時區計算。另用台積電日 K 核對鴻海 24 個、環球晶 9 個半年報來源的時間、數值及商品資訊。[個股頁實測](../reports/pine-taiwan-filed-source-workspace.json) · [原始碼、設定與新增的 12 份原生匯出](../testdata/pine-tv-taiwan-filed-source-context-20261203.json) · [修正前的本站診斷及財報回應](../testdata/pine-site-taiwan-filed-source-20261203.json)

先前核對鴻海季報 `TOTAL_EQUITY_FQ` 時，本站回應有 19 期，首筆為 2022 年 3 月 31 日，末筆序號為 18。TradingView 在對應的日、週、月圖請求中回傳 23 或 94。該次原稿與六筆序號差異均已保留。[當次逐棒差異](../reports/pine-taiwan-filed-sources.json) · [當次本站回應](../testdata/pine-site-taiwan-filed-source-20261203-quarter.json.gz)

12 月 3 日在 TradingView 的「Pine 相容性驗證」版面執行兩份 v6 原稿，保存 18 份原生匯出。以 12 月 2 日為分析日，鴻海與環球晶各有兩筆 2021 年第三、四季權益總額可由申報文件核對，本站在各公司實際申報日才提供該筆數值。限定最近 19 期時，日、週、月及六種分鐘 K 共有 189 根已收棒的價量輸入相同，5,481 個讀值相符。改取 21 期時，兩邊的第一筆日線財報都是 2021 年 9 月 30 日。在 24 根日 K 上共 696 個讀值相符，修正前有 192 個差異。在個股頁原樣貼上同一腳本並調整參數，21 期的 672 個財報讀值也逐筆吻合。[原稿與原生匯出索引](../testdata/pine-tv-taiwan-quarterly-source-20261203.json) · [四份申報紀錄與報表頁碼](../testdata/pine-site-taiwan-quarterly-source-20261203-filings.json.gz) · [逐棒重播](../reports/pine-taiwan-quarterly-sources.json) · [個股頁重播](../reports/pine-taiwan-quarterly-source-workspace.json)

改取 24 期時，原生計算使用了 2020 年第四季，本站也缺少 2021 年第一、二季。在 24 根可比日 K 上，起算時間和棒序號仍有 192 個讀值待驗證。另一份原稿檢查兩家公司各 19 個財報來源。2021 年起共有 874 筆原生觀測，其中 223 筆早於對應來源在本站的首筆資料，只作起算參考。其餘有 641 筆在本站找到同日資料，另有 10 筆在收錄期間內缺少對應資料。首次重播有 24 筆同日收盤值出現差異。[首次逐棒差異](../reports/pine-taiwan-quarterly-sources.json) · [本站資料與回應索引](../testdata/pine-site-taiwan-quarterly-source-20261203.json)

再於「Pine 相容性驗證」版面執行 38 個季報來源的原稿，兩次原生日誌逐位元組相同。另以一份 v6 原稿在九種主圖週期讀取鴻海與環球晶的加權平均股數、毛利及稀釋 EPS，同時計算來源值減去最近整數的殘值。日 K 重複執行一次，共保存十份精度原生日誌。例如鴻海 2025 年第四季的原始申報資料推算出 14,105,463,857.014061 股，原生來源取到 14,105,463,857.0141 股，兩者在腳本內減去整數後仍相差約 0.000038 股。[原稿、設定與原生匯出](../testdata/pine-tv-taiwan-quarterly-precision-20261203.json)

校正 Pine 財報輸入精度後，兩家公司 2022 至 2025 年第四季共有九筆加權平均股數及其殘值與 TradingView 一致。`request.security` 的來源歷史在日、週、月及六種分鐘 K 均核對到這九筆。`request.financial` 在日、週、月 K 各有 154 筆相同主圖價量下的同日觀測，各 308 個數值與殘值之中，差異由 35 個減至 17 個。六種分鐘圖的這批匯出沒有可核對的同日財報更新。個股頁在日、週、月 K 各產生 163 筆日誌，逐筆與本站隔離重播一致。[逐棒比較與缺值日期](../reports/pine-taiwan-quarterly-precision.json) · [個股頁實測](../reports/pine-taiwan-quarterly-precision-workspace.json)

重播原來的 38 個來源後，641 筆同日收盤值中仍有 15 筆差異，包含鴻海毛利 5 筆、環球晶現金及短期投資與不動產廠房設備淨額共 4 筆，另有兩家公司的加權股數及 EPS 共 6 筆。後六筆已附當期財報的頁碼與數值，原生值與當期輸入的差異仍保留待驗證。[申報對照與修正前後的重播索引](../testdata/pine-site-taiwan-quarterly-precision-20261203.json) · [38 個來源修正後的逐棒資料](../testdata/pine-site-taiwan-quarterly-precision-20261203-history.json.gz)

從專案根目錄建置這次的開發版並重播上述原稿。仍有觀測差異時，重播指令會寫出完整報告並回傳失敗。

```sh
npm --prefix web run build -- --mode pine-preview --outDir dist/pine-quarterly-stage
node --experimental-strip-types web/tests/browser/pine-taiwan-filed-sources.cjs web/dist/pine-quarterly-stage tmp/pine-filed-sources.json
node --experimental-strip-types web/tests/browser/pine-taiwan-quarterly-sources.cjs web/dist/pine-quarterly-stage tmp/pine-quarterly-sources.json
node --experimental-strip-types web/tests/browser/pine-taiwan-quarterly-precision.cjs web/dist/pine-quarterly-stage tmp/pine-quarterly-precision.json
```

在專案根目錄可使用同一份驗證版、原生匯出及本站快照重播四份半年報原稿。

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-half-year-balances.cjs web/dist/pine-preview tmp/pine-half-year-balances.json
node --experimental-strip-types web/tests/browser/pine-taiwan-half-year-balances.cjs web/dist/pine-preview tmp/pine-honhai-equity.json equity
```

#### v6 表格儲存格的越界與缺值索引

2026 年 12 月 2 日在 TradingView「Pine 相容性驗證」版面，以環球晶（`TPEX:6488`）一般交易時段的一分 K 執行 74 份原稿，涵蓋 11 個 `table.cell_set_*()` 函式。36 份成功執行，各匯出 16 根歷史 K 棒。本站行情與原生輸出的時間、開高低收及成交量逐棒相同，576 筆日誌逐字吻合。本站每根的 `plot(close)` 也等於當棒的原生收盤價。[原稿、原生輸出與圖檔索引](../testdata/pine-tv-taiwan-table-indices-20261202.json) · [本站逐棒重播報告](../reports/pine-taiwan-table-indices.json)

其餘 38 份原稿各自重跑，以當次腳本顯示的錯誤視窗核對診斷。欄越界回報 `RE10039`，列越界回報 `RE10040`，兩者都越界時先回報欄。兩個動態索引分別在 `bar_index` 4 和 7 出錯。本站舊版在全部 38 例中繼續執行。修正後，每例的錯誤代碼、訊息、K 棒與原稿行號均吻合。首次讀取時有四筆視窗文字與重跑不同，兩次觀察都保存在原始紀錄。[原生診斷紀錄](../testdata/pine-tv-taiwan-table-indices-20261202-observations.json.gz) · [修正前重播](../testdata/pine-site-taiwan-table-indices-20261202-before.json.gz)

在表格底色測試中，`int(na)` 出現在欄或列座標時都會選到索引 0。五張原生圖檔分別核對缺欄、缺列、左上格、右下格及略過設定的情況。11 個函式各測一次缺欄、一次缺列，另一座標合法時 22 份原稿均成功。另兩份原稿將缺值搭配越界座標，兩次均回報該座標越界。其他視覺屬性的缺值結果與盤中形成棒仍須取得對應原生輸出。

同樣五份原稿也在本站個股頁各用 Canvas 2D 與 WebGL 2 執行。十張畫面逐張量測，缺欄與缺列都塗在左上格，指定 `(1, 2)` 時移至右下格，略過設定時沒有藍色儲存格。從這個頁面套用動態越界原稿時也能看到原生錯誤代碼、出錯的 K 棒與原稿行號。[個股頁十張圖的量測報告](../reports/pine-taiwan-table-indices-legend.json)

台積電日 K 另有一份 v6 原稿使用 `panel.cell_set_text(row=1, column=0, text=…)`。開發中曾因執行器重複傳入原稿行號，導致具名引數的更新被略過。修正後用同樣 454 根日 K 重播，11 月 20 日第 0 欄、第 1 列會從 `Update me` 更新為原生圖中的 `Close 2000`。[台積電原稿](../testdata/pine-tv-taiwan-tables-20261126-v6.pine) · [原生表格](../testdata/pine-tv-taiwan-tables-20261126-v6.png) · [開發版差異](../testdata/pine-site-taiwan-table-indices-20261202-named-before.json.gz) · [重播結果](../reports/pine-taiwan-tables.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-table-indices.cjs web/dist/pine-preview reports/pine-taiwan-table-indices.json
```

#### v6 表格的自動列高、多行文字與內框

2026 年 12 月 2 日在 TradingView「Pine 相容性驗證」版面執行兩份 v6 原稿。第一份在台積電、元大台灣 50 與環球晶的日、週、月及六種分鐘 K 上記錄行情，並繪出單行、多行、空字串及末尾換行的儲存格。第二份在環球晶一分 K 對照九組欄數、內框與外框設定。扣除相同設定的重複匯出，兩份原稿用原生價量重播的 **512 筆全數吻合**。用本站行情重播，**380 筆**具備相同輸入，結果全部相符。其餘 122 筆價量不同、4 筆行情標記缺漏、6 筆在分析日仍未收棒。[原稿、原生日誌及圖表匯出](../testdata/pine-tv-taiwan-table-row-metrics-20261202.json) · [逐棒結果與排除原因](../reports/pine-taiwan-table-rows.json)

環球晶的原生圖檔顯示，內框寬度會增加自動列高，單獨加外框或增加一欄時列高維持一致。本站依這些量測修正了多行文字的行距、儲存格上下留白與內框對列高的影響。在 1.5 倍像素密度的 Windows 瀏覽器，以 1280 與 1050 像素兩種窗寬，分別用 Canvas 2D 和 WebGL 2 開啟個股頁。修正前有 516 個量測值超出容差，涵蓋高度、列的位置及文字行數或行距。修正後，16 張本站圖中的 **324 個列高**與各列相對位置均在原生匯出的兩個裝置像素內。[修正前的實測差異](../testdata/pine-site-taiwan-table-row-metrics-20261202-before.json.gz) · [修正後的圖表量測](../reports/pine-taiwan-table-rows-legend.json)

本次量到 12 種數值字級的列高。字級 8 以上另核對了實際文字行數，三行範例也核對了基線間距。字級 1、5、7 的字形、其他平台的字型、自動欄寬及形成中 K 棒的逐次更新仍待驗證。

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-table-rows.cjs web/dist/pine-preview reports/pine-taiwan-table-rows.json
```

#### v6 報價表的百分比寬高、覆寫與提示

2026 年 12 月 2 日在 TradingView 的「Pine 相容性驗證」版面貼上同一份 v6 原稿。台積電、元大台灣 50 和環球晶各自跑過日、週、月及 1、5、10、15、30、60 分 K。38 份 Pine Logs 中有 3 份與先前的匯出逐位元組相同。35 份獨立輸出共有 560 筆，使用原生價量重播時，收盤價圖列與日誌字串全部吻合。另以本站 Go API 回應重播，422 筆同輸入結果全部吻合。其餘 128 筆價量不同、4 筆本站來源標記缺漏、6 筆週棒或月棒尚未收完，報告逐筆保留原因。[原稿與原生匯出](../testdata/pine-tv-taiwan-table-cells-20261202.json) · [逐棒結果與排除紀錄](../reports/pine-taiwan-table-cells.json)

原稿用兩個占滿窗格寬度或高度的色條量出表格可用空間。指定欄寬 8.5% 時，TradingView 的窄欄會裁切長文字。本站修正前，環球晶報價表的長文字把欄撐至 499 個裝置像素。修正後，指定寬高以窗格兩側各留 10 個 CSS 像素後的可用空間計算。內框占用相鄰儲存格之間的間距，文字依儲存格或合併範圍裁切。環球晶一分 K 的四組輸入在 Canvas 2D 與 WebGL 2 都已對照原生畫面，尺寸容差為兩個裝置像素。直接設定及事後逐項修改所畫出的表格區域相同。原生和本站均顯示 `TPEX:6488 close 562.00`，清除提示或用 `table.cell()` 覆寫後，滑鼠移到價格欄時該提示消失。[修正前的尺寸量測](../testdata/pine-site-taiwan-table-cells-20261202-before.json.gz) · [個股頁的八次顯示結果](../reports/pine-taiwan-table-cells-legend.json)

這組原生截圖也留下不同字型與字級的自動列高差異。後續重跑已核對表頭、成交量列及覆寫後的價格列，另以兩份原稿擴充字級與框線的量測。17 個表格修改函式在清單中分別保留已核對的行為。[自動列高的原生對照與剩餘範圍](#v6-表格的自動列高多行文字與內框)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-table-cells.cjs web/dist/pine-preview reports/pine-taiwan-table-cells.json
```

#### v6 腳本自訂名稱與編譯診斷

2026 年 12 月 2 日，TradingView Pine Editor 對本站執行器索引中的 28 個名稱給出了編譯診斷。例如，單獨讀取 `box.style_dashed` 會收到 CE10272，呼叫未宣告的 `safe_add` 會收到 CE10271。在函式引數位置使用 `$pick` 會收到 CE10013。32 份原稿涵蓋個別名稱、同時出現多個錯誤及離開區域作用域後的引用。本站修正前會接受三個未宣告的方框樣式，修正後 32 份原稿的診斷文字與位置均與原生記錄相符。這 28 項在清單中分別列為未宣告名稱或不合法識別字。[原稿、圖表設定與原生診斷](../testdata/pine-tv-taiwan-script-names-20261202.json) · [修正前的本站結果](../testdata/pine-site-taiwan-script-names-20261202-before.json.gz)

其中 23 個名稱可由腳本作者自行宣告。兩份有效原稿在台積電、0050 及環球晶留下 14 份原生匯出，涵蓋日、週、月及六種分鐘 K。扣除重複匯出後，從 TradingView 價量重播的 192 筆輸出全部一致。以本站行情重播的 168 筆同輸入結果也全部一致。另有 10 根 K 棒價量相異、11 根缺少行情、2 根尚未收完及 1 根前棒不同，均保留待驗證。[逐棒結果與排除原因](../reports/pine-taiwan-script-names.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-script-names.cjs web/dist/pine-preview reports/pine-taiwan-script-names.json
```

#### v6 跨月分鐘 K 的成交量與歷史修訂

2026 年 12 月 2 日在已登入的「Pine 相容性驗證」版面重跑 11 月的同一份原稿。台積電日線五根主圖 K 棒的價量相同，日誌從 3,796 筆增為 3,802 筆。0050 在 11 月 26 日多出五根一分 K，27 日多出一根。兩次都有的 3,731 根子棒中，15 根的當棒價量有變，計入回看與指標後共有 61 筆輸出改變。12 月 2 日另一次重跑所得 CSV 與當日首次匯出完全相同。報告保存兩次分析截止日及每個差異欄位的原值與新值。[TradingView 原稿、設定與匯出](../testdata/pine-tv-taiwan-minute-reconciliation-20261202.json) · [重跑紀錄與本站快照](../testdata/pine-site-taiwan-minute-reconciliation-20261202.json)

本站現在用同一檔股票、同一交易日的累計成交量比對正式分鐘檔。環球晶有 19 天可核對至 13:25，11 月 16 日只到 13:07。六種分鐘週期合計有 **390 根**原先標為缺漏的 K 棒恢復了成交量，另有 **169 根**可確認前方的空檔沒有成交。核對前後的 K 棒數、時間與原始價量一致。若逐筆檔與正式分鐘檔不一致，或當日檔案的筆數、修訂版號對不上，會繼續標記缺漏。[逐棒與逐欄差異](../reports/pine-taiwan-minute-evidence.json)

跨月原稿從 11 月 17 日至 12 月 2 日，在台積電、0050 與環球晶日線請求六種分鐘 K。12 月 2 日的主圖日成交量另以證交所、櫃買中心六份報表核對總股數及鉅額交易。扣除同一主圖的重複匯出後，使用 TradingView 價量重播的 **26,646 筆**日誌全數相符。使用本站行情並逐筆核對當棒、前三根回看與陣列位置後，共有 **12,414 筆**符合相同輸入，結果全數相符。當中有 11,982 筆完整子棒輸出，每張主圖分別有 3,993 筆來自環球晶、1 筆來自 0050。0050 其餘子棒的價量、回看或時間格仍有差異，盤中更新與收棒重算也保留待驗證。[交易所原始報表](../testdata/pine-official-taiwan-block-day-20261202.json.gz) · [本站行情補齊前後的回應](../testdata/pine-site-taiwan-minute-reconciliation-20261202-exchange.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-minute-evidence.cjs web/dist/pine-preview reports/pine-taiwan-minute-evidence.json
```

#### v6 日線圖請求 0050 與環球晶的分鐘 K

在 TradingView 的台積電、0050、環球晶日線圖貼上同一份 v6 指標。原稿在迴圈內以 `request.security_lower_tf()` 取得 0050 與環球晶的 1、5、10、15、30、60 分 K，依陣列順序輸出價量、歷史索引、成交量變動、動能、變動率與均量。2026 年 11 月 3、4、5、26、27 日的五份 Pine Logs 共 18,980 筆。台積電和 0050 各重複匯出一次，兩對原檔分別完全相同。另行匯出 11 月 2 日與 25 日的行情，補足每種週期前三根 K 棒的回看。用匯出的開收棒時間與價量執行原稿，三種主圖設定的 **11,388 筆**日誌字串與排列順序全數相符。[原稿、圖表設定與五份匯出](../testdata/pine-tv-taiwan-regular-minutes-20261129.json) · [回看用原稿與原生日誌](../testdata/pine-tv-taiwan-regular-minutes-20261129-lookback.json)

改用本站個股頁行情後，每張日線圖有 5 筆主圖價量、52 筆子棒陣列長度、1,647 筆完整子棒輸出可對照。陣列長度核對當日完整時間格，子棒逐筆核對當棒與前三根 K 棒的時間、價量及陣列位置。三張圖合計 **5,112 筆同輸入結果全部相符**，已扣除重複匯出。同一張主圖下，環球晶在六種週期各有 1,201、177、75、38、11、3 筆子棒相符。0050 在有正式分鐘行情的 11 月 4 日，四種週期各有 112、18、5、7 筆相符。0050 的 30、60 分 K 仍缺少可逐筆核對的完整回看。[本站分鐘行情來源與 API 回應](../testdata/pine-site-taiwan-momentum-20261129-minute-sources.json) · [逐棒結果、排除原因及原始日誌位置](../reports/pine-taiwan-regular-minutes.json)

在 11 月 29 日的快照中，每張圖各有 112 筆原生子棒對應到本站標記資料不完整的 K 棒。當時的唯讀查詢也顯示，兩檔股票在上述七個交易日均無本站逐筆成交紀錄可供交叉核對。該次紀錄保留這些分鐘的缺值。12 月 2 日另以本站保存的累計成交量核對，結果列於上節。[逐筆與分鐘資料庫紀錄筆數](../testdata/pine-site-taiwan-regular-minutes-20261129-coverage.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-regular-minutes.cjs web/dist/pine-preview reports/pine-taiwan-regular-minutes.json
```

#### 台股 v6 動能與變動率

在 TradingView「Pine 相容性驗證」以台積電（2330）、鴻海（2317）、環球晶（6488）及元大台灣 50（0050）的日、週、月與六種分鐘 K 執行 `ta.mom()`、`ta.roc()` 及 `ta.change()` 原稿，行情截止日為 2026 年 11 月 27 日。本站以原生價量逐棒重現最初 64 份匯出的 10,772 筆日誌，以及追加 20 份週線合併匯出的 348 筆日誌。先前 7 筆差異出現在限定計算根數的鴻海主圖首棒。修正後，`gaps_on` 會取到當時已收盤的鴻海週 K，調換請求順序及單獨使用 `gaps_on` 的原稿也能重現。[動能原稿與原生匯出](../testdata/pine-tv-taiwan-momentum-20261129.json) · [週線原稿、順序及匯出](../testdata/pine-tv-taiwan-momentum-probes-20261129.json)

本站現已重現原先 53 個編譯及執行錯誤，涵蓋參數型別、布林與數值多載、動態長度及回看上限。另有 14 個回看越界案例對上原生錯誤、發生棒與函式呼叫位置，6 個編譯案例對上訊息及行欄。Pine Editor 更換腳本時曾短暫顯示上一份原稿的訊息，已保留該次畫面文字，並以其後連續兩次相同的診斷核對。另有兩次執行未取得可讀的原生輸出，仍待驗證。[原生編譯訊息與未取得輸出的原稿](../testdata/pine-tv-taiwan-momentum-compiler-20261129.json) · [修正前的逐棒與診斷紀錄](../testdata/pine-site-taiwan-momentum-20261129-before.json.gz)

以本站行情、相同參數及交易時段重播，動能案例有 6,862 個同輸入讀值，追加的週線案例有 1,178 個，合計 **8,040 個逐項相符**。扣除 6 份同設定重複匯出後，共 7,360 個。計入前須核對腳本實際使用的主圖歷史價量、來源週期、時間戳及缺值位置。報告保存了未計入的欄位與每個案例的主圖價量差異。[逐棒結果及輸入比對](../reports/pine-taiwan-momentum.json)

環球晶與 0050 的六種分鐘 K 均取自本站個股頁的行情 API。環球晶新增 557 個相符讀值，包含 48 根一分 K 的主圖動能。0050 的盤中取樣行情在 48 根一分 K 中有 47 根成交量與原生不同。六種分鐘 K 的主圖動能都缺少完整的同輸入對照，只有 1、15、30 分 K 各一對鴻海週線請求讀值可計入，共 6 個。這批匯出涵蓋歷史棒，盤中逐次更新與收棒重載仍待核對。[分鐘行情來源、區間及 API 紀錄](../testdata/pine-site-taiwan-momentum-20261129-minute-sources.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-momentum.cjs web/dist/pine-preview reports/pine-taiwan-momentum.json
```

#### v6 台股歷史回看與 `max_bars_back()`

在「Pine 相容性驗證」版面以台積電及鴻海執行 55 支 v6 原稿，保存 86 份原生日誌及 24 個編譯或執行診斷案例。使用原生價量重播日、週、月及六種分鐘 K，12,588 筆日誌逐棒相符。其中兩份為相同設定重複匯出，扣除後共 11,988 筆。原稿涵蓋缺值、動態索引、計算根數、跨股週線及低週期陣列。[原稿、圖表設定與原生結果](../testdata/pine-tv-taiwan-history-buffers-20261129.json)

使用本站行情時，主圖價量、計算起點與腳本實際讀取的 K 棒都能對齊的有 4,181 筆，扣除重複匯出後的 3,881 筆全數相符。其中 1,045 筆低週期陣列為空，另有兩筆各含一根鴻海一分 K。主圖與資料請求均設定 `calc_bars_count=12` 時，台積電日線及週線各 12 根的跨股讀值全部相符，60 分 K 的整列輸入仍待對齊。要求 300 根資料時，本站鴻海週線快照只有 274 根，兩邊的 `bar_index` 起點不同。報告逐項保留因輸入不同而無法驗證的棒及欄位。[逐棒重播報告](../reports/pine-taiwan-history-buffers.json)

已修正宣告、引數及動態回看的界線。原生允許 `max_bars_back(close, 5000)`，直接讀取 `close[offset]` 可到 10,000 根，將收盤價存入自訂序列後則可到 5,000 根。第九根 K 棒才越界的案例，本站與 TradingView 均在該棒指出原稿行號。修正後 24 個診斷有 23 個相符。未宣告的 `noPrice` 在原生編輯器執行兩次都出現內部 TypeError，本站指出未宣告的變數名稱。此次原生匯出取自休市中的歷史 K 棒，盤中擴充緩衝區及收棒重載仍待核對。[修正前的逐項結果](../testdata/pine-site-taiwan-history-buffers-20261129-before.json.gz)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-history-buffers.cjs web/dist/pine-preview reports/pine-taiwan-history-buffers.json
```

#### v6 台股營收、基本 EPS 與稀釋 EPS 年增率

在「Pine 相容性驗證」版面的台積電圖表執行 v6 原稿，保存 105 份 Pine Logs、22,824 筆日誌及兩筆嚴格模式錯誤。原稿跨股請求營收與 EPS、本期年增率、兩種 `gaps` 和指定美元時的百分比。匯出涵蓋日、週、月與六種分鐘 K，保留四次原檔一致的重複匯出。台積電與 0050 的稀釋 EPS 年增率 TTM 在嚴格模式均回報原生商品解析錯誤，15 個可執行的嚴格模式缺值案例另有日誌。[原稿、設定與原生匯出](../testdata/pine-tv-taiwan-fiscal-growth-20261129.json)

以本站財報、發布時點及行情重播後，12,664 筆的主圖開收棒時間與 OHLCV 可對齊，其中 10,379 筆完整日誌與 TradingView 相同，扣除重複匯出後為 9,735 筆。台積電 2025 年 9 月 2 日至 2026 年 11 月 27 日的 300 根日 K，在季、半年、全年及近四季請求均對上，包括半年缺值。現有清單逐項列出三個欄位、11 種有效欄位和期間組合已核對的股票。鴻海季報 EPS 有每股計算基礎差異，台半缺少可核對的發布依據，一分 K 樣本沒有同輸入的完整 K 棒，這些範圍保留待驗證。[逐棒報告](../reports/pine-taiwan-fiscal-growth.json) · [台積電十期歷史營收與發行人財報](../internal/httpapi/pine_tsmc_growth_revenue.json)

友達、群創與中鋼的六份週線日誌可獨立檢查正負號。兩期 EPS 都為負時使用去年同期的絕對值作分母，虧轉盈時沒有新的成長率點，`gaps_off` 延續上一個有效值。使用原生 EPS 作為運算輸入的 114 組同期數值、1,446 筆週線日誌吻合。這組結果單獨列入運算測試。另以七檔台股的本站快照，經登入端點重播此前 598 個財報請求，HTTP 狀態和完整回應均符合舊版紀錄。[財報回歸驗證](../testdata/pine-site-taiwan-fiscal-growth-20261129-regressions.json)

可用下列指令逐棒重播。只要仍有差異或兩邊行情無法對齊，指令會寫出明細並以非零狀態結束。

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-fiscal-growth.cjs web/dist/pine-preview reports/pine-taiwan-fiscal-growth.json
```

#### v6 台股跨股請求的週期、乘數與子棒

在「Pine 相容性驗證」版面原樣執行三份 v6 指標，從台積電的日、週、月與六種分鐘圖請求鴻海行情。113 份 Pine Logs 保存主圖與請求內的 `timeframe.period`、`timeframe.main_period`、乘數、八個週期判斷值、起訖時間與 OHLCV。請求涵蓋 1 至 1,440 分鐘、1 至 365 日、1 至 52 週、1 至 12 個月及六種秒 K，合計 1,875 種。四份重複匯出均與各自的前一次原檔相同。[三份原稿、參數、圖表設定、匯出與原生診斷](../testdata/pine-tv-taiwan-resolution-units-20261129.json)

用匯出的行情重新執行原稿，16,643 筆完整日誌全部吻合。另從本站行情按主圖開收時間、OHLCV、請求歷史長度及子棒順序逐筆核對輸入。可比的 10,288 筆全數吻合，包含 646 筆主圖、8,920 筆跨股取值、683 筆子棒與 39 筆完整陣列長度。扣除重複匯出後，兩組分別為 16,289 筆與 10,105 筆。1,745 種請求至少有一筆本站相同行情，包含全部 1,440 種分鐘週期。秒 K 的原生輸出與本站逐筆資料缺口分別留存。四種逐筆週期所屬批次在第一根 K 棒收到 TradingView 方案限制錯誤 `RE10065`，其數值分支仍待驗證。[逐棒輸出、納入條件與未對齊的原始差異](../reports/pine-taiwan-resolution-units.json)

鴻海在 2025 年 7 月 30 日停牌，本站來源當天留有四價與成交量均為零的紀錄。進階分析現在略過這種紀錄。124 種長週期共 894 筆原本為零的最低價，重跑後均符合 TradingView 的 112.5 元。另用獨立匯出的週線成分核對鴻海 2025 年全部 242 根日 K，找出長週期成交量剩餘一股差異的日期。4 月 11 日證交所成交 297,865,611 股，其中單一證券鉅額交易 535,000 股，兩筆組合鉅額交易均未包含鴻海。本站保留可核對的 297,330,611 股，TradingView 原生紀錄為 297,330,610 股。這些整棒仍列為輸入不同。[停牌公告](https://www.twse.com.tw/staticFiles/news/news/tsecnews/8a8216d697fc438f01985582a3690192.pdf) · [原生週線與成分日 K](../testdata/pine-tv-taiwan-weekly-inputs-20261129.json) · [證交所日成交與鉅額報表](../testdata/pine-official-twse-2317-resolution-units-20250411.json.gz) · [修正前的本站重播](../testdata/pine-site-taiwan-resolution-units-20261129-before.json.gz)

**沒有正規成交的日子沒有 K 棒。** 冷門股票有些日子只有零股或鉅額交易，本站來源那天的最高、最低、收盤都是 0，但成交量大於 0；興櫃股票沒有成交的日子則是開盤空白或前一天均價、其餘為 0。這些日子原本會畫成價格 0 的 K 棒，讓座標軸、週 K 與月 K 的最低價和所有指標都出錯。12 月 27 日到 TradingView 核對 47 檔（上市、上櫃、興櫃、ETF），規則是：

- 最高、最低、收盤都沒有價格的日子一律沒有日 K，不論那天成交量是 0、幾股零股，或 600 萬股鉅額（5455 在 2026 年 4 月 8 日）。47 檔、9,932 個這種日子裡，TradingView 都沒有 K 棒；45 檔有 K 棒的日子和本站有收盤價的日子完全相同，1594 和 00625K 各差一天，是兩邊來源不同。
- 那天的成交量也不算進週 K 和月 K。5455 那一週 TradingView 是 5,068 股，4 月是 541,135 股。整週都沒有正規成交就沒有週 K（6236 在 2026 年 3 月 9 日那週）。
- 分鐘 K 一根都沒有。
- 只要有收盤價就保留，例如興櫃第一天沒有開盤價的紀錄。

腳本通知、快速選股和 Pine 選股器的伺服器程式用同一份讀取程式（`web/src/pine-data.ts`），JavaScript 與 Rust 兩個引擎收到的 K 棒相同，不必各自處理。`bar_index` 會少掉這些日子，和 TradingView 相同。這些股票當天的最後一根 K 棒是前一個有成交的日子，腳本通知會列為「無當日 K 棒」。[取值與比對](../testdata/pine-tv-taiwan-no-trade-days-20261227.json)

重現這批對照可執行下列指令。

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-resolution-units.cjs web/dist/pine-preview reports/pine-taiwan-resolution-units.json
```

#### v6 台股成交量足跡與分價買賣量

在 TradingView 的「Pine 相容性驗證」版面執行四份 v6 原稿，保存 36 份圖表 CSV 與 26 份 Pine Logs。台積電涵蓋日、週、月及六種分鐘 K，鴻海另有日、週與一分 K，跨股原稿從台積電九種週期請求鴻海日線。圖表與日誌各做了兩次重複匯出，四對原檔分別逐位元組一致。[圖表、原稿及一跳價位列](../testdata/pine-tv-taiwan-footprint-rows-20261129.json) · [三跳價位列原稿與日誌](../testdata/pine-tv-taiwan-footprint-rows-20261129-grouped.json)

本站的 `request.footprint()` 日線先取一分 K，週線和月線取一小時 K。分鐘圖先讀本站秒 K，有缺再讀分鐘資料。買賣方向由子 K 的開收盤價及前一根方向判定，分配成交量時直接依腳本的 `ticks_per_row` 計算。價格跳空、收盤集合競價的影線、價格位於列邊界，以及買量恰為下列賣量三倍，都有原生個案可核對。[TradingView 成交量足跡計算方式](https://www.tradingview.com/support/solutions/43000726164-volume-footprint-charts-a-complete-guide/)

秒 K、逐筆 K 與分鐘圖足跡所用的逐筆成交來自 FinMind 歷史逐筆成交（`TaiwanStockPriceTick`，2018-12-07 起）。圖表或腳本查詢某段期間時，`/api/v1/pine-tape/{symbol}?group=dates` 會為區間內最近 60 個尚無逐筆成交的交易日排入下載工作；同一檔股票已有下載進行中就不重複排入，FinMind 回覆過「無資料」的日子也不再查詢（`internal/httpapi/pine_tape.go`）。下載期間這些日子的足跡為 na，個股頁的進階分析會提示下載的工作編號與日期，完成後重新套用即可。2026-12-04 台積電的 9,025 筆成交中，價格上漲的成交有 1,436 筆標為 `TickType` 1、6 筆為 2，下跌的成交有 1,449 筆為 2、7 筆為 1：FinMind 的 1 是外盤（買方主動），2 是內盤（賣方主動），與永豐 Shioaji 的編號相反。

匯出去重後有 30,456 個圖表讀值。固定使用同一份一跳日誌時，修正前有 2,097 個差異，修正後剩 437 個。三跳原生列在子 K 分量時會取整，一跳列加總後無法還原所有三跳列的股數。改用獨立匯出的對應列寬，30,456 個讀值全數吻合。另有台積電十分 K 的 100 跳案例，以一跳日誌重新分組也吻合。[修正前的逐棒紀錄](../testdata/pine-site-taiwan-footprint-rows-20261129-before.json.gz) · [每個價位、缺值、成交量與跨股輸出](../reports/pine-taiwan-footprint-rows.json)

從獨立保存的 TradingView 分鐘行情重算一跳與三跳的分價列，台積電、鴻海各有 33 根日 K 兩種列寬都逐價吻合。加上可核對的小時行情與跨股請求，共 7,771 個圖表讀值一致。換成本站行情，台積電三十分 K 的 11 根、一小時 K 的 5 根同時有相同主圖行情與完整分價列，兩種列寬共 864 個讀值全部相同。[原始分鐘行情與本站資料來源](../testdata/pine-tv-taiwan-signed-volume-20261128.json) · [逐棒重播報告](../reports/pine-taiwan-footprint-rows.json)

完整本站行情仍有 11,664 個讀值不同。例如 2026-11-27 台積電的 TradingView 一分 K 紀錄有 256 根，足跡為 25,765,000 股。本站同時段有 265 根，合計 26,346,000 股。只有本站收錄的九根合計 510,000 股，另外 29 根相同時間的一分 K 在本站合計多了 71,000 股，兩者加總正好是 581,000 股的差額。當天日 K 的成交量為 39,065,491 股。截至該日，本站台積電和鴻海的逐筆成交資料筆數均為零。報告保存兩檔各 19 個重疊交易日的一分 K 時間與股數差異。盤中更新、其他失衡與價值區參數仍待驗證。[本站逐筆資料查詢](../testdata/pine-site-taiwan-footprint-rows-20261129-tape.json) · [各棒的納入範圍與差異](../reports/pine-taiwan-footprint-rows.json)

在個股頁開啟進階分析並貼上同一份原稿，以本站保存的行情操作台積電日 K 的一跳、三跳價位列，切換三十分 K，再貼上請求鴻海日線的原稿。四次圖表共 100 個圖例值，逐一與本站重播結果相同。[個股頁圖例與行情請求](../reports/pine-taiwan-footprint-rows-legend.json)

重播指令為 `node --experimental-strip-types web/tests/browser/pine-taiwan-footprint-rows.cjs web/dist/pine-preview reports/pine-taiwan-footprint-rows.json`。

#### v6 參數依其他欄位啟用或停用

在「Pine 相容性驗證」版面的台積電圖表實際切換濾網、價格種類、週期與倍數。TradingView 依 `active` 停用欄位時，原稿仍使用先前設定的值。重新啟用可繼續編輯，取消與恢復預設值各自還原對應的設定。保存了 12 組穩定狀態、切換過程中兩次短暫的欄位狀態，以及日、週、月和六種分鐘 K 的 22 份 CSV。取消與重設後的兩組重複匯出各自逐位元組相同。[Pine 原稿、圖表設定、欄位狀態與原生 CSV](../testdata/pine-tv-taiwan-active-inputs-20261129.json)

本站現在以腳本在隔離引擎運算出的條件控制參數欄位。修正前，在本站實際操作 12 組設定時，每組的六個欄位全部可以編輯。修正後，從個股頁操作滑鼠及鍵盤，12 組設定狀態及 5 次套用、取消與重設後的收盤圖例均吻合。本次涵蓋布林、列舉、整數和浮點數。其他輸入類型、未執行分支內的輸入與 `display` 參數仍待原生比對。[個股設定與圖表讀值](../reports/pine-taiwan-active-inputs-legend.json) · [修正前的個股設定](../testdata/pine-site-taiwan-active-inputs-20261129-legend-before.json.gz) · [修正前重播](../testdata/pine-site-taiwan-active-inputs-20261129-before.json.gz)

依 CSV 內容去重後，以本次原生行情重播的 10,560 個讀值均一致。以本站行情重播時，當根棒及均線回看區間均能核對的 7,370 個讀值全部一致。報告保留未篩選的 231 個不同讀值與各筆排除原因。台積電一根十分 K 的收盤價，在先前原生匯出為 2,140，本次為 2,150。兩次原檔與受影響的均線回看區間均可查閱。[逐棒重播、行情差異與歷史修訂](../reports/pine-taiwan-active-inputs.json)

重播指令為 `node --experimental-strip-types web/tests/browser/pine-taiwan-active-inputs.cjs web/dist/pine-preview reports/pine-taiwan-active-inputs.json`。個股頁測試使用 `PINE_QA_SCOPE=taiwan-v6-active`。

#### v6 列舉參數與跨股週線重算

在 TradingView「Pine 相容性驗證」版面貼入同一份 v6 原稿，以列舉選擇開盤、最高、最低或收盤價，並切換比較價位與成交量單位。台積電日 K 實際測了 16 種組合，同一個選擇也傳入鴻海前一週的價格運算。另保存台積電週、月及六種分鐘 K、鴻海日與週 K、0050 與台半日 K。41 份 CSV 都有完整原檔，台積電日 K 與獨立擷取的鴻海 300 根週 K 各重複匯出一次，兩組都逐位元組相符。[四份 Pine 原稿、圖表參數、原生匯出與三則診斷](../testdata/pine-tv-taiwan-enum-inputs-20261129.json)

依完整 CSV 內容去重後，用原生行情重播的 44,616 個讀值一致。用本站行情時，各組設定合計有 1,546 筆已收棒樣本的時間、棒序及開高低收量相同。其中 683 筆還能在兩邊獨立確認所引用的鴻海週 K。合計 27,108 個可核對讀值全數相符。報告也保存完整本站行情下的 1,446 個差異。鴻海 300 根週 K 與本站的棒序起點不同，六種分鐘 K 的部分歷史視窗沒有原生週線讀值。這些部分保留待驗證。[逐棒數值、參數切換及各棒的排除原因](../reports/pine-taiwan-enum-inputs.json)

在個股頁貼上原稿，依序切換三個選單再回到預設值，18 次圖表讀值一致。本次修正讓不同列舉型別的相等比較及重複成員標題在編譯時報錯，並補上預設值未列於選項時的原生錯誤代碼。三份原稿的代碼、訊息、行及欄均已對上 TradingView。函式庫匯出的列舉及輸入欄位的 `display` 參數仍待驗證。[個股頁選單、圖表與編譯錯誤](../reports/pine-taiwan-enum-inputs-legend.json) · [修正前的重播](../testdata/pine-site-taiwan-enum-inputs-20261129-before.json.gz) · [後續的啟用條件驗證](#v6-參數依其他欄位啟用或停用)

重播指令為 `node --experimental-strip-types web/tests/browser/pine-taiwan-enum-inputs.cjs web/dist/pine-preview reports/pine-taiwan-enum-inputs.json`。個股頁測試可使用 `PINE_QA_SCOPE=taiwan-v6-enum`。

#### v6 指標折線與水平線的實線、虛線和點線

在 TradingView「Pine 相容性驗證」版面執行同一份 v6 原稿，測試 `plot.linestyle_*` 與 `hline.style_*` 的六個常數、兩種預設線型，以及 1、2、3、5 四種線寬。保存台積電日、週、月及六種分鐘 K，另有鴻海、台半與 0050 日 K。台積電日 K 重複匯出的完整 CSV 相同。六張原生圖像保留日 K 的三種縮放、重複擷取、台積電十分 K 與台半日 K。[原稿、圖表設定、13 份匯出與六張原生圖像](../testdata/pine-tv-taiwan-strokes-20261129.json)

每張圖取末段 80 根 K 棒，逐棒核對 19 欄，包含隨漲跌變動的折線與每七棒一次的缺值。排除重複匯出後，原生行情重播的 18,240 個讀值相符。使用本站行情時，740 根已收棒的棒序、起訖時間及開高低收量均相同，14,060 個讀值全數相符。另有 220 根因缺棒、棒序或行情不同而保留，其中台積電月 K 的本站紀錄有 64 根，原稿從第零棒開始計算，兩邊無相同棒序。完整本站行情的 629 個差異與原因都可在報告查閱。[逐欄數值、缺值、棒序與原圖量測](../reports/pine-taiwan-strokes.json)

從個股頁開啟「進階分析」並貼入原稿，在 Canvas 2D 與 WebGL 2 各自擷取實際圖表。逐一比對 26 條水平樣本的線寬、線段、間距與端點，允許邊緣光柵化相差一個裝置像素。例如在 1.5 倍像素密度下，線寬 5 的水平虛線在兩邊都連續著色 35 像素、留空 42 像素。同寬的 `plot` 虛線自末筆資料向前延續，原生圖的一個週期為 83 像素，本站兩種繪圖模式也都是 83。對原圖與修正前後的本站截圖採用相同量法，兩種模式各由 41 項差異降為零。清單將這六個線型常數列為通過。其他繪圖參數、平移到歷史區段的端點及盤中更新仍依各自證據驗收。[個股頁數值與逐線量測](../reports/pine-taiwan-strokes-legend.json)

數值重播指令為 `node --experimental-strip-types web/tests/browser/pine-taiwan-strokes.cjs web/dist/pine-preview reports/pine-taiwan-strokes.json`。個股頁瀏覽器測試的 `PINE_QA_SCOPE=taiwan-v6-strokes` 會分別執行兩種繪圖模式。

#### v6 台積電月 K 引用鴻海週 K 的價格差異

在 TradingView 已登入的「Pine 相容性驗證」版面重跑原方框腳本，並用兩份 v6 原稿分別讀出台積電圖上的跨股請求，以及鴻海自身週 K 與成分日 K 的開高低收。三次方框匯出的 48 根月 K 行情與 17 個腳本欄位一致。另兩份原稿的月 K 跨股匯出與鴻海週 K 匯出各重複一次，每組兩次完整 CSV 位元組相同。方框的末次完整 CSV 另含當時開啟的日 K 探針欄位。14 份新匯出均保留原檔。[逐次匯出、Pine 原稿、參數與圖表設定](../testdata/pine-tv-taiwan-weekly-inputs-20261129.json)

13 個方框與價格差異都能追溯至鴻海的四根週 K，起始交易日為 2022-12-26、2023-01-16、2023-10-23 與 2024-01-22。例如 2023-01-16 當週，本站最低價與收盤價均為 98.1 元。TradingView 在鴻海週 K、組成該週的日 K 及台積電跨股請求均讀到 98.099998 元，在 Pine 算式內也能讀出這個差值。固定本站台積電月 K、原稿與交易時段，只換入從鴻海獨立匯出的週 K，17 欄 × 48 棒共 816 個讀值全部相符。兩邊主圖的時間與開高低收量均已核對，11 月末棒保留匯出時尚未收月的狀態。使用本站原行情的 13 筆差異及各自的對應週已列入報告。[本站行情與獨立週行情的逐棒重播](../reports/pine-taiwan-weekly-inputs.json)

在鴻海、台積電、富邦金、0050 與台半的週 K 上，用同一份原稿呼叫 `request.security_lower_tf()` 取得成分日 K。共有 869 根已收週 K 的主圖與全部日 K 輸入逐筆相同，62 欄共 53,878 個當期讀值一致，含開高低收、時間、成交量及超過該週交易天數時的缺值。週 K 匯出有 300 棒，本站封存行情的起點較晚，`bar_index` 另按實際歷史長度核對。鴻海與台半各自獨立匯出的 300 根日 K 也和對應週線內的日 K 行情一致。[原生匯出與兩種資料來源的重播報告](../reports/pine-taiwan-weekly-inputs.json)

重播指令為 `node --experimental-strip-types web/tests/browser/pine-taiwan-weekly-inputs.cjs web/dist/pine-preview reports/pine-taiwan-weekly-inputs.json`。

#### v6 台股區間方框、時間座標與越界診斷

在 TradingView「Pine 相容性驗證」版面執行十份 v6 方框原稿，使用截至 2026 年 11 月 27 日的台股資料，保存 27 份原生 CSV 與五則錯誤。腳本從末段 48 根 K 棒開始運算。四棒區間及跨股週線兩份原稿各重複匯出一次台積電日 K，每組兩次的完整 CSV 均相同。[原稿、圖表設定和原生匯出](../testdata/pine-tv-taiwan-range-boxes-20261129.json)

在台積電的九種週期及鴻海、環球晶、0050 的日 K，逐棒核對當期方框、前期複本與時間座標方框。排除重複匯出後，有 376 根的當棒及所需前棒行情相同，這些棒的 4,888 個物件數量及座標讀值全部相符。台積電一分 K 在這批資料中缺少足夠的連續相同輸入。台積電日 K 的本站圖表可讀出與原生末棒相同的 17 個欄位。[逐棒重播與繪圖座標](../reports/pine-taiwan-range-boxes.json) · [本站圖表讀值與錯誤訊息](../reports/pine-taiwan-range-boxes-legend.json)

棒索引定位的方框可畫到最後棒往後 500 棒，以及執行當棒往前 10,000 棒。當腳本逐棒設定右界為 `bar_index + 501`，TradingView 在棒序 47 報出 `RE10020`。第一根就設定 `last_bar_index + 501` 會在棒序 0 報錯。往前超出界限會報出 `RE10026`。修正前本站接受這五份越界原稿，修正後的錯誤代碼、棒序、訊息及原稿行號均與原生一致。使用時間戳記繪製的原稿也保留在重播內。

台積電圖上以鴻海前一週高低價繪製方框時，有 24 根日 K、47 根週 K、43 根月 K 的當棒與請求資料可核對，四個邊界合計 456 個讀值相同。原先週 K 有一根的複本右界及頂端不同，46 根的更新計數相差一次。修正 `ta.change()` 的首次呼叫後，48 根週 K 的 17 個欄位逐棒相同，含第一根的缺值。月 K 的更新計數也已相符，原始輸出還有 13 個差異，出現在鴻海的週高、週低、週收盤價及相關的方框座標。六種分鐘 K 在這批跨股案例仍缺少足以核對方框的相同輸入。

另在原生編輯器執行同一份 `ta.change()` 對照原稿，比較全域、`if`、三元運算式及 `and`、`or` 右側的呼叫。當條件跳過前三根 K 棒時，第一次實際呼叫之前的棒不會填入這個呼叫的歷史。原稿測試 1 與 3 棒的回看長度，已保存台積電日、週、十分 K 及重複日 K 共四份原生 CSV。排除重複匯出後，139 根相同行情的七個差分及條件輸出共 973 個讀值全部相符，包含每個欄位的首筆有效值與缺值位置。十分 K 另有五根當棒成交量不同。[條件差分原稿與四份原生匯出](../testdata/pine-tv-taiwan-change-history-20261129.json) · [本站修正前的重播](../testdata/pine-site-taiwan-change-history-20261129-before.json.gz)

重播指令為 `node --experimental-strip-types web/tests/browser/pine-taiwan-range-boxes.cjs web/dist/pine-preview reports/pine-taiwan-range-boxes.json`。

#### v6 台股每股淨值與普通股權益

2026 年 11 月 29 日在「Pine 相容性驗證」的原生 Pine Editor 執行四份 v6 原稿，資料截止於 11 月 27 日。從六檔個股與 0050 匯出 23 份 CSV，保留每次匯出的完整 300 根 K 棒、圖表參數和一則原生錯誤。三組重複匯出各自逐位元組相同。[原稿、原生輸出與診斷](../testdata/pine-tv-taiwan-book-value-20261129.json)

原樣執行 `request.financial()` 時，台積電、鴻海與環球晶各 300 根日 K 的季報每股淨值、普通股權益及收盤價除以每股淨值，共 2,700 個讀值逐棒相同。0050 有 299 根行情完全相同，三個欄位在兩邊都為空值。台積電用 `TTM` 請求每股淨值會收到商品解析錯誤，本站重現了相同的原生訊息。[修正前後逐棒重播](../reports/pine-taiwan-book-value.json)

本站以資產負債表和同一會計期間的股本附註計算這兩個欄位。股本含有待註銷的普通股或尚未登記的普通股換股權利時，核對該期附註的金額與發布時間。原有八批財報快照包含 462 個相異查詢，新舊後端對每個查詢的 HTTP 狀態與完整回應均相同。[本站財報輸入與 API 對照](../testdata/pine-site-taiwan-book-value-20261129.json) · [股本科目的申報依據](../internal/httpapi/pine_book_value_capital.json)

跨股原稿在台積電的日、週、月及六種分鐘 K 均已執行。週 K、月 K、30 分鐘和 60 分鐘這批輸入沒有同時符合行情、收棒狀態與起算棒序的樣本。富邦金的原生每股淨值與普通股權益除以股數有差異，中華電與台半尚缺可核對的財報來源，鴻海與環球晶的半年報歷史及部分股數請求仍待驗證。這些差異保留在逐項清單內。

#### v6 商品流通股數與市值

以 2026 年 11 月 27 日為分析日，在 TradingView 的「Pine 相容性驗證」版面原樣執行兩份 v6 原稿。一份直接在六檔台股與 0050 讀取 `syminfo.shares_outstanding_total`，另一份從台積電圖表請求同業的日 K 和週 K。保留全部 18 份匯出，兩組重複日 K 匯出的原始位元組各自相同。[原稿、時間範圍與原生輸出](../testdata/pine-tv-taiwan-profile-capital-20261129.json)

下列四檔股票在 2025 年 9 月 2 日至 2026 年 11 月 27 日各有 300 根已收日 K。每根的時間、開高低收和成交股數均相符。流通股數、股數與整數的差值、市值及成交量除以股數，共 4,800 個讀值逐棒相同，已扣除重複匯出。先前使用季報、年報與商品股數的 14 欄原稿也重新比對，兩次日 K 匯出各 4,200 個讀值均相符。[修正前後的逐棒結果](../reports/pine-taiwan-profile-capital.json) · [個股頁的實際圖例](../reports/pine-taiwan-profile-capital-legend.json)

| 商品 | 財報普通股股本（新台幣） | 庫藏股（股） | TradingView 與本站的商品流通股數 |
| --- | ---: | ---: | ---: |
| 台積電 2330 | 259,323,650,000 | 0 | 25,932,400,000 |
| 鴻海 2317 | 140,757,465,000 | 1,483,078 | 14,074,216,922 |
| 環球晶 6488 | 5,281,137,000 | 0 | 528,114,000.00000006 |
| 中華電 2412 | 77,574,465,000 | 0 | 7,757,450,000 |

這四筆商品資料與申報的每股面額 10 元、已發行股數六位有效數字及扣除庫藏股的結果相符。環球晶的原生值經百萬股換算後帶有可觀察的小數，原稿把差值放大一億倍，本站亦得到相同結果。商品資料使用選定分析日的股數，財報請求依指定期間回傳各期數字。本站核對發行人身分、股本、庫藏股與股權登記資料，並依分析截止日處理後續申報。[發行人與公開財報](../internal/httpapi/pine_profile_share_disclosures.json) · [本站股本、庫藏股與登記原始紀錄](../testdata/pine-site-taiwan-profile-capital-20261129-inputs.json)

九種主圖週期都已執行跨股原稿。對四家有股本依據的公司，逐棒核對主圖行情、目標 K 棒起訖時間、收盤價及請求對齊位置後，共有 946 組相同輸入。每組五個股數相關讀值、合計 4,730 個值相符，已扣除重複匯出。部分分鐘圖上的跨股請求在原生匯出中沒有有效讀值。[各週期可比對的 K 棒與排除原因](../reports/pine-taiwan-profile-capital.json)

台半用本次財報算出 244,716,250 股，原生商品資料為 247,716,000 股，差 2,999,750 股。富邦金的原生值為 14,007,400,000 股，本站缺少可核對的同期普通股股本及庫藏股。兩檔均保留待驗證。0050 在兩邊的商品股數均為缺值，300 根日 K 中有 299 根可核對全部行情輸入。台積電月圖另外記錄了兩筆鴻海日收盤價的來源精度差異。2022 年 12 月 30 日原生為 99.900002、本站為 99.9，2023 年 1 月 31 日原生為 99.699997、本站為 99.7，對應市值亦受影響。各股的自由流通股數仍待核對。[逐欄差異與所用行情](../reports/pine-taiwan-profile-capital.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-profile-capital.cjs web/dist/pine-preview reports/pine-taiwan-profile-capital.json
```

#### v6 鴻海與環球晶的年度流通股數

在 11 月 27 日收盤後的台積電圖上，原樣執行 `request.financial()` 讀取鴻海與環球晶的 `TOTAL_SHARES_OUTSTANDING`。本站原先接受季報請求，年報請求會回報欄位尚未對應。現在兩家公司都可讀取年報股數。本站使用年底股本、庫藏股及申報附註，並依各自的公開日期限制固定分析日可見的資料。鴻海 2025 年報的 13,962,738,922 股自 2026 年 3 月 16 日可見，環球晶的 478,114,000 股自 3 月 10 日可見。[原稿、圖表設定及十一份 TradingView 匯出](../testdata/pine-tv-taiwan-annual-shares-20261129.json) · [申報日期與股數來源](../internal/httpapi/pine_issuer_share_basis.json)

2025 年 9 月 2 日至 2026 年 11 月 27 日的 300 根台積電日 K，每根的十個欄位均相符，包含季報、年報、兩種 `gaps`、時間及成交量。重複匯出的日 K 檔案也逐位元組一致。一分 K 的兩次原生匯出都出現整段財報缺值。十一份匯出中，本站可確認開高低收、成交量、時間邊界與棒序一致的 14,090 個讀值全部相符，此數包含兩份重複匯出。使用原生圖表行情搭配本站財報時，週 K 和月 K 仍分別有 318 和 435 個差異，均發生在本站可取得的該期別首筆股數之前。[逐棒結果及差異位置](../reports/pine-taiwan-annual-shares.json)

另以七檔上市櫃商品核對商品資料、財報及流通股市值。台積電原生商品欄位 `syminfo.shares_outstanding_total` 為 25,932,400,000 股，同根日 K 的季報股數為 25,932,365,000 股。首次重播的 22 份原生匯出與當時本站實際回傳的缺值、差異及診斷均已保存。後續四檔股票的商品股數比對見上節。[商品與財報原生對照](../testdata/pine-tv-taiwan-share-profiles-20261129.json) · [首次逐項重播報告](../reports/pine-taiwan-annual-shares.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-annual-shares.cjs web/dist/pine-preview reports/pine-taiwan-annual-shares.json
```

#### v6 跨股函式回傳值與十萬根分鐘成交量

2026 年 11 月 29 日，在已登入的「Pine 相容性驗證」版面重新執行台積電成交量 v6 原稿。資料截至 11 月 27 日，採一般交易時段、標準 K 線及未還原股利的價格。九種週期各匯出一次，另重複匯出日 K。與前一天的對應匯出相比，1,740 根有效 K 棒的開高低收及全部 28 個腳本欄位均相同。圖表還包含另一個指標，其額外的 `Plot` 欄使兩批 CSV 的檔案雜湊不同。兩批原檔均已保存。[第二批原稿、設定與原生匯出](../testdata/pine-tv-taiwan-signed-volume-repeat-20261129.json) · [第一批原生匯出](../testdata/pine-tv-taiwan-signed-volume-20261128.json)

在一分 K 計算買賣方成交量時，舊引擎會重跑呼叫端其他成交量函式。現在遇到由獨立函式產生、依原順序傳入請求的數值組合，引擎會在請求商品與週期內計算該函式。台積電與鴻海各自使用 100,000 根原生一分 K。首批 30 份成交量匯出的 142,240 個讀值及第二批十份的 48,720 個讀值均逐棒相符。略過鴻海停牌日零價紀錄後，使用本站行情可逐棒核對的讀值分別為 52,855 和 18,833 個，均相符。[成交量逐棒報告](../reports/pine-taiwan-signed-volume.json) · [第二批逐棒報告](../reports/pine-taiwan-signed-volume-repeat.json)

多組瀏覽器重播同時執行時，三次一分 K 重播達到 30 秒時限。改在單一瀏覽器依序執行相同腳本，各次耗時約 20.7 至 22.3 秒，每次的 8,400 個值均相符。首次逾時與再次完成的結果按腳本、原生匯出與引擎版本一併保存。[各次執行紀錄](../testdata/pine-site-taiwan-volume-watchdog-20261129.json)

12 月 3 日的回歸測試中，四個一分 K 案例在多個瀏覽器同時執行時逾時。使用同一個 30 秒瀏覽器時限，依序重跑四個案例，每個案例的 8,400 筆原生讀值均相符。紀錄保留各次逾時、原稿與匯出的識別資料，以及包含資料傳送的總耗時。[12 月 3 日的各次重播紀錄](../testdata/pine-site-taiwan-volume-watchdog-20261203.json)

12 月 2 日以新版 v6 引擎重播時，鴻海的 `signed-repeat` 在多組測試同時執行時再次達到 30 秒時限。使用相同的原稿、鴻海一分 K 與時限單獨重播，25.2 秒完成，8,400 個讀值與 TradingView 匯出全部一致。兩次結果均已留存。[本次逾時與單獨重播紀錄](../testdata/pine-site-taiwan-volume-watchdog-20261202.json)

另一份 v6 原稿同時讀取台積電主圖與鴻海日 K。它測試函式回傳兩個值、交換取值順序、將 `hl2` 傳入函式後讀取前一棒、主圖與請求共用區域變數，以及每隔一根主圖 K 棒才執行請求。十次匯出各有 48 根有效 K 棒、16 欄。兩次日 K 原生 CSV 逐位元組相同。[函式原稿、設定與原生匯出](../testdata/pine-tv-taiwan-tuple-controls-20261129.json)

舊引擎把主圖的隔棒條件也套到鴻海日 K，造成 155 個計數相異。例如 11 月 16 日台積電日 K 上，TradingView 的計數為 3，舊引擎為 2。修正後，7,680 個原生行情讀值逐棒相符，包括缺值位置。用本站行情重播，可確認輸入一致的 3,928 個值全部相符。納入行情不同的時段時共有 213 個差異。[修正前重播](../testdata/pine-site-taiwan-tuple-controls-20261129-before.json.gz) · [修正後逐棒報告](../reports/pine-taiwan-tuple-controls.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-signed-volume-repeat.cjs web/dist/pine-preview reports/pine-taiwan-signed-volume-repeat.json
node --experimental-strip-types web/tests/browser/pine-taiwan-tuple-controls.cjs web/dist/pine-preview reports/pine-taiwan-tuple-controls.json
```

#### v6 巢狀請求的歷史長度與台股成交量

2026 年 11 月 28 日在「Pine 相容性驗證」版面，使用台積電與鴻海的一般交易時段、標準 K 線及未還原股利的報價，分別保存 30 份成交量與 36 份歷史長度圖表匯出。資料截至 11 月 27 日，涵蓋日、週、月以及 1、5、10、15、30、60 分鐘。另從 Pine Logs 保存兩檔股票各 100,000 根一分 K 的時間、開高低收、成交股數與前收盤價。[成交量原稿與原生匯出](../testdata/pine-tv-taiwan-signed-volume-20261128.json) · [巢狀請求原稿與原生匯出](../testdata/pine-tv-taiwan-nested-history-20261128.json)

在宣告 `calc_bars_count=13` 的鴻海一分 K 上，腳本內的函式透過外層 `request.security()` 請求 37 根同股同週期資料，TradingView 的主圖、外層與內層索引均從 0 到 12。直接呼叫同一個函式時，索引從 0 到 36。另四支匯入 `TradingView/ta/14` 成交量函式的巢狀原稿，最後索引都是 99,999。重複匯出的鴻海成交量原稿，兩份 CSV 逐位元組相同。`libdelta` 原稿的最後三欄保留原始圖名，其值分別取自累計成交量差的開盤值、最高值及收盤值。[原稿與各次匯出](../testdata/pine-tv-taiwan-nested-history-20261128.json)

修正前，在台積電圖表跨股請求鴻海 13 根一分 K 時，外層與內層序列都從 24 開始。31 份一般請求匯出以原生行情重播時，共有 260 個讀值相異。修正後，這批匯出的 4,697 個原生行情讀值，以及使用本站相同輸入的 2,307 個讀值，逐棒吻合。[巢狀請求修正前](../testdata/pine-site-taiwan-nested-history-20261128-before.json.gz) · [巢狀請求逐棒報告](../reports/pine-taiwan-nested-stock-history.json)

鴻海另一支原稿同時使用買賣方成交量與累計成交量差。它原本只算最後 160 根，修正後能使用這次本站行情快照的 5,034 根一分 K。這個案例有 5,046 個讀值能確認依賴的輸入相同，修正前有 2,528 個相異，修正後全部對上。[成交量修正前](../testdata/pine-site-taiwan-signed-volume-20261128-before.json.gz) · [成交量逐棒報告](../reports/pine-taiwan-signed-volume.json)

台積電 11 月 23 日 09:00 的一小時，11 月 24 日取得的原生日誌有 58 根一分 K，共 33,654,000 股。11 月 28 日另行匯出的原生日誌有 59 根，共 33,665,000 股。本站同一時段有 60 根，共 33,774,000 股。兩次 TradingView 成交量腳本都輸出買方量 16,322,000 股。這幾份匯出各自保留。[成交量原始資料](../testdata/pine-tv-taiwan-signed-volume-20261128.json)

重播會使用完整輸入歷史，再取原生 CSV 匯出範圍內的圖點。例如四支單獨呼叫成交量函式的鴻海原稿，各自使用 100,000 根原生一分 K，分別核對匯出的 300 根、11 欄，結果全部吻合。報告的 `changes` 使用各欄所選時段的列號，從 0 起算。兩個元素依序代表列號及本站值，僅有列號代表本站未畫出該圖點。[巢狀請求逐棒報告](../reports/pine-taiwan-nested-stock-history.json)

11 月 28 日的引擎重播同時使用多個成交量函式的 30 份匯出，在本站行情可確認輸入相同的 52,828 個讀值上全部吻合。納入不同輸入後，142,240 個讀值中有 63,297 個差異。當時用完整的原生一分 K 歷史重播，30 次均達到 30 秒時限。同一支日誌原稿在兩檔股票上，分別重現最近五個交易日的分鐘數及股數。[11 月 28 日引擎重播紀錄](../testdata/pine-site-taiwan-signed-volume-20261129-before.json.gz) · [目前引擎的成交量逐棒報告](../reports/pine-taiwan-signed-volume.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-signed-volume.cjs web/dist/pine-preview reports/pine-taiwan-signed-volume.json
node --experimental-strip-types web/tests/browser/pine-taiwan-nested-stock-history.cjs web/dist/pine-preview reports/pine-taiwan-nested-stock-history.json
```

#### 多週期大型腳本的編譯與次要環境

2026 年 12 月 5 日以使用者提供的 1,545 行 v6 多週期腳本（原稿不納入版本庫）在台積電日 K 實測：腳本在 1 分 K 請求的 expression 內再請求 5 分、15 分與日線，另有一個日線請求，`dynamic_requests=true`。修正前本站編譯超過 100 秒，個股頁在 30 秒時限內逾時。

- **請求規則檢查**（`web/src/pine-request-rules.ts`）：推算 series 性質時，變數只要自我參照（`x := x + 1`）就不存入備忘表，每個函式呼叫點又重讀一次函式內容，耗時呈指數成長。現在以 Tarjan 的 low-link 判斷：自我參照不影響結果；只有讀到堆疊上更外層、尚在計算中的變數時才暫不存入。函式回傳值依引數性質快取。動態請求腳本只有在請求位於迴圈、函式為匯出函式或 `calc_bars_count` 帶型別錯誤時才需要這些性質，其餘情況直接略過。編譯由超過 100 秒降為 0.7 秒。
- **次要環境**（`web/src/pine-request-expressions.ts`、`web/src/pine-requests.ts`）：PineTS 在每個請求環境重跑整份腳本，原本會在 5 分 K 環境裡再為 1 分 K 包裹內的 15 分與日線、以及無關的日線請求各開一個環境，整棵請求樹跑了兩輪。編譯時改為記下每個 expression 經由變數、條件與函式讀到的請求，執行時只開啟該 expression 需要的巢狀請求；外層請求的運算元只有在通往目前 expression 的擷取點，或目前 expression 需要其值時才重算。輸出與修正前逐項相同（29 條序列、505 個標籤、表格與背景色），Node 中的總時間由 60 秒以上降為 15 秒。個股頁的 30 秒執行時限改為只計腳本本身的計算：引擎等待本站回傳資料（K 棒、商品資訊、事件、函式庫）時暫停計時（`web/src/pine-engine.ts`），與 TradingView 不把行情載入計入腳本時間相同。開發版個股頁第一次套用需依序讀取 1、5、15 分 K，總共約 42 秒完成，其中讀資料約 10 秒；已快取時約 23 秒。
- **TradingView 原生對照**（同日擷取，2330 日 K）：TradingView 編譯 28 秒、合計約 41 秒。日 K 計算的均線、布林、MK 觸發、戰法分數與日線持有狀態，2021-10 以後與原生完全一致，差異都在本站日 K 起點 2021-08-02 後的暖機期。多週期欄位依賴分鐘 K：TradingView 的 1 分 K 從 2026-03-03 起，本站從 2026-11-03 起；11-06 以後多數交易日相同，11-09、11-13、11-18、11-19、11-27、12-02、12-03 仍有一個週期的分數不同，待逐日比對分鐘 K，記為待驗證。
- **分鐘 K 回補與原生分鐘輸入**（12 月 5 日）：經使用者同意，以 FinMind 官方分鐘行情把台積電 1 分 K 補到 2026-03-02（約 5 萬根，與 TradingView 這支腳本的 1 分 K 歷史相當）。以 `request.security_lower_tf` 取得 TradingView 2026 年 2 月至 11 月 2 日的 1、5、15 分 K：本站分鐘 K 在 166 個交易日中每天都有部分分鐘的價格或成交量不同（1 分 K 有 1,166 根價格、2,559 根成交量不同；全日成交量多數差 1～17 張）。把腳本的分鐘輸入全部換成 TradingView 的分鐘 K 後，2026-03-03 至 12-02 的每個欄位逐日與原生相同；03-03 以前本站有值而原生為 na，因為 TradingView 只載入約最近 5 萬根 1 分 K。剩餘差異全部來自分鐘資料來源，記為待驗證。
- **執行時限**（`web/src/pine-engine.ts`、`web/pine-worker-build.ts`）：分鐘 K 補長後，同一腳本與其 V2.8 版在台積電日 K 的計算時間由約 17 秒增為約 65 秒，超過 30 秒時限。PineTS 每建立一個序列物件都以 `Object.defineProperty` 設定兩個欄位，改為一般指定後計算時間減少約 15%，輸出逐位元組相同。腳本本身的計算時限放寬為 120 秒（仍不計等待資料的時間），以容納與 TradingView 相同長度的分鐘歷史。
- **請求的預設根數**（12 月 20 日，`web/src/pine-request-history.ts`、`web/src/pine-requests.ts`）：上面「TradingView 只載入約最近 5 萬根 1 分 K」的原因不在 1 分 K 本身。以六支探測原稿在使用者的 TradingView 實測，`request.security()` 沒有 `calc_bars_count`、腳本也沒有宣告時：從圖表請求較小週期取最近 10 萬根（台積電 1 分 K 回到 2025-06-05，冷門的 1457 回到 2020-04-08，以根數計；日 K 與 60 分 K 圖相同），較大或相同週期取全部；在請求的運算式裡再請求時，取外層根數 × 外層週期 ÷ 內層週期，最多約 1 萬根（1 分外層 10 萬根時，15 分 6,666、60 分 1,666、日 K 69 根，5 分 10,070、3 分 10,146）。但同一商品同一週期的請求共用最寬的視窗：圖表另有日線與 5 分請求時，1 分請求裡的日線與 5 分也是全部與 10 萬根。這支腳本在 1 分請求裡再請求 5 分與 15 分（日線另有圖表請求），內層 5 分只有約 1 萬根，往回推正好到 3 月初。本站尚未照做這兩個預設：本站在執行中才得知各視窗，巢狀請求先取少、之後被放寬時整份腳本要重算一次（這支腳本在十檔多花 0.8 倍時間、文字相同）；從圖表請求的 10 萬根上限會讓請求帶有根數，個股頁回放便不能沿用次要週期（`web/tests/pine-worker.test.mjs` 的沿用測試多讀一次 60 分 K）。本站目前的一分 K 不到 10 萬根，兩者都還不影響結果；一分鐘歷史補完前，改為只在資料實際超過 10 萬根時才限制。[六支原稿](../testdata/pine-tv-taiwan-v6-lower-depth-20261220.pine) · [原生日誌](../testdata/pine-tv-taiwan-v6-lower-depth-20261220.json)
- **K 棒回放**（`web/pine-worker-build.ts`）：回放每揭露一根 K 棒，靜態執行階段都另開一次完整計算，不等前一次結束；每秒一根時同一腳本同時跑數十份計算，沒有一份在時限內完成，標籤與表格都不顯示。現在計算中收到的變更只在本次結束後，以當時的 K 棒與參數再算一次；計算出錯也不再讓執行階段停在「計算中」。V2.8 在 3324 日 K 回放時，標籤與表格隨回放更新，落後約一次計算的時間（3324 約 30 秒，台積電約一分鐘）。TradingView 的回放只計算新揭露的 K 棒，本站的增量回放待實作。
- **回放沿用次要週期**（`web/src/pine-request-reuse.ts`、`web/src/pine-request-expressions.ts`、`web/pine-vela-build.ts`）：回放開始與結束時，靜態執行階段不再重開，改在同一個 worker 以回放的 K 棒重算。`request.security()` 的次要週期環境在該執行階段內保留；之後的計算若終點不晚於保留的終點、起點相同（以時間固定，不是從終點往回數）、沒有 `calc_bars_count` 與 lookahead，且編譯期分析確認運算式經由變數、條件與函式都讀不到 `barstate.islast` 等最後一根狀態、`last_bar_index`、`last_bar_time`、`timenow`，也不寫 Pine Logs 或警示，就直接沿用。參數變更、歷史資料回補時清除。V2.8 在台積電日 K：完整計算約 57 秒，之後截到 2026-09-03、09-04、11-20 的三次重算各 4.1～4.6 秒（原本 41～55 秒），三次的輸出與各自全新計算逐項相同（繪圖物件編號除外）；起點以終點往回數的日線請求若沿用會改變暖機結果，因此不沿用。瀏覽器中 3324 回放開始到文字出現由約 35 秒降為約 7 秒。
- **回放逐根接續**（`web/pine-worker-build.ts`、`web/src/pine-worker.ts`）：靜態執行階段保留上次計算的 PineTS 與執行環境。圖表的 K 棒若只是在末端多出 K 棒、其餘每根都相同（回放揭露下一根），就以即時模式同一套 `stockApplyChartUpdate` 接著計算新的 K 棒，不再從頭重算；請求的次要週期只延伸到圖表目前最後一根。回放開始與結束一律重新計算（`stockReset`），參數、可視範圍或歷史變動時也重新計算。這與 TradingView 的回放相同：每根揭露的 K 棒都以新的最後一根執行，曾是最後一根時畫下的物件會留著。V2.8 在台積電日 K 由 09-03 延伸到 09-04 只需 0.12 秒，一次延伸到 11-20（54 根）1.0 秒，兩者都與各自全新計算逐項相同（繪圖物件編號除外）；瀏覽器中 3324 回放播放時，表格與標籤每根即時更新。
- **今天的圖回放**（12 月 27 日，`web/pine-vela-replay-build.ts`、`web/src/pine-engine.ts`）：即時的圖在回放中一律以靜態模式計算。原本仍是即時模式，`request.security()` 的週 K、月 K 直接取今天為止的那一根：日 K 圖回放到星期一時，沒有開 lookahead 的週收盤就顯示本週最新的價格。現在顯示上週五的收盤。回放結束，或播到最後一根時，恢復即時模式，並補上期間的更新。計算中開始或結束回放、多走一根 K 棒，都會在這次算完後以最新的 K 棒再算，被取代的那次計算不顯示。
- **盤中更新與回放時的請求**（12 月 27 日，`web/pine-worker-build.ts`、`web/pine-tick-build.ts`、`web/pine-execution-build.ts`、`web/pine-realtime-build.ts`、`web/src/pine-worker.ts`）：和 Rust 引擎逐筆比對後，修正原本的引擎在「圖表繼續走」時的五種錯，改完後每走一步的結果都和用當時全部 K 棒重新計算相同（`web/tests/pine-chart-goes-on.test.mjs`）。請求裡再請求主圖的 K 棒會停在舊值；`request.security_lower_tf()` 直接要價格並設定 `calc_bars_count` 時，之後的 K 棒進來仍只留那麼多根（`calc_bars_count` 是開始時的歷史根數，寫成運算式的 `close + 0` 原本就是對的）；為了資料算過兩遍的腳本，在回放時對主圖商品的請求停在回放起點；請求的那根 K 棒走到回放之後時，裡面再請求的分鐘只有第一根；計算中改參數時，被中斷那次的記錄混進新的一次。
- **打開後立刻換週期**（12 月 27 日，`web/pine-vela-load-build.ts`）：第一批 K 棒還在載入就按「1 分」，成交量不會出現，畫面也只有約 93 根而不是 200 根。圖表只在「第一次載入」帶出成交量並設定縮放，那次載入被換週期取代後就沒有人做。現在由最先畫出 K 棒的那次載入負責；使用者移除的成交量不會被加回來。資料視窗一秒內的第二次更新原本直接丟掉，會停在前一次的數值，現在一秒到時補上最後一次。
- **重複套用沿用結果**（`web/src/pine-engine.ts`）：靜態計算完成時，保留畫面模型、警告、Pine Logs 與該次回答過的執行環境查詢，鍵為腳本原始碼、腳本參數與屬性、商品、週期、圖表樣式、交易時段、資料請求上限及全部 K 棒的雜湊。在同一張圖再套用相同腳本時直接顯示，不啟動計算；K 棒、腳本參數或屬性、腳本讀取的可視範圍改變，或查詢未保留的執行環境時才交給計算。被取代的那次計算若留有結果，其 worker 暫時保留（最多一個，連同次要週期環境），接手的計算因此在回放時仍沿用分鐘週期。最多保留三支腳本的結果，15 分鐘後失效，以便讀到之後匯入、而圖表 K 棒未變的請求資料。3324 日 K 的 V2.8 第一次 33 秒，取代套用 3 秒（腳本編譯），之後開始回放約 7 秒出現結果。

#### v6 台股商品輸入與一分鐘子棒

2026 年 11 月 28 日，在 TradingView 已登入的「Pine 相容性驗證」版面確認 Pine Editor 顯示 Pine Script® v6。以台積電和鴻海執行 26 支 v6 原稿，保存 82 次圖表匯出及四個編譯或執行診斷。68 次獨立執行用於逐棒比對，另五次匯出用於重建兩檔股票各 4,000 根原生一分 K，九次較早的匯出也保留各自的檔案與欄位位置。主圖涵蓋日、週、月及 1、5、10、15、30、60 分鐘，資料截止於 11 月 27 日。[子棒原稿、設定與匯出](../testdata/pine-tv-taiwan-minute-constituents-20261128.json) · [商品輸入原稿、設定與匯出](../testdata/pine-tv-taiwan-minute-bindings-20261128.json)

在台積電延遲行情圖上，`input.symbol("TWSE:2330")` 實際傳回 `TWSE_DLY:2330`。字串常值及 `input.string("TWSE:2330")` 會保留 `TWSE:2330`。這會影響原稿中的字串比較，以及 `request.security_lower_tf()` 與主圖能共用多少根歷史資料。在主圖指定 13 根、請求指定 37 根的原稿中，使用商品選擇器時主圖有 37 根，使用字串常值時主圖有 13 根。本站也已核對跨股請求、空白商品預設值，以及無效 `calc_bars_count` 的編譯與執行診斷。[逐棒比對報告](../reports/pine-taiwan-minute-constituents.json)

修正前有 512 個同輸入讀值相異。修正後 83,614 個同輸入讀值與 TradingView 一致，使用原生匯出行情重播的 193,101 個讀值也一致。對於只依賴當根價格的序列，另外逐棒核對了 19,756 個可重現的讀值。這些數字的範圍有重疊。[修正前報告](../testdata/pine-site-taiwan-minute-constituents-20261128-before.json.gz) · [修正後報告](../reports/pine-taiwan-minute-constituents.json)

用完整本站行情重播，仍有 34,585 個讀值與原生輸出相異。例如 11 月 27 日 09:55 的台積電五分 K，TradingView 的一分鐘子棒有兩根，共 107,000 股。本站同一時段有五根，共 219,000 股。報告保留兩組時間與成交量，以及各案例因主圖行情、歷史起點或子棒不同而排除的筆數。這些時段和盤中即時更新仍待驗證。[逐棒報告與原始子棒](../reports/pine-taiwan-minute-constituents.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-minute-constituents.cjs web/dist/pine-preview reports/pine-taiwan-minute-constituents.json
```

#### v6 台股圖表的顯示位置

在個股「進階分析」按「資料視窗」，可以讀取游標所在 K 棒的指標值。腳本可以用 `plot(..., display=display.data_window)` 把數值放進資料視窗，也可以用 `+` 和 `-` 指定多個顯示位置。價格軸和狀態列各自依原稿設定顯示。

在 TradingView 的台積電圖表執行 28 支原稿，保存 37 份 CSV、六張圖表快照與七個原生編譯診斷。涵蓋日、週、月和六種分鐘 K，以及從台積電請求鴻海週 K。日 K 的同一支原稿重複匯出兩次，CSV 完全相同。另有一支原稿遇到 TradingView 伺服器編譯錯誤，已保留該原稿與訊息，等待原生輸出。[原始碼、設定與匯出清單](../testdata/pine-tv-taiwan-display-20261128.json)

原生 v6 可以區分五個具名顯示位置的聯集和 `display.all`。對 64 種可區分的集合，八支原稿逐一核對了 4,096 組運算元的聯集、兩個方向的差集與相等判斷。修正前有 6,909 個同輸入數值不同。修正後 21,595 個同輸入數值均逐棒吻合，七個診斷也對上原生訊息、代碼與位置。使用完整本站行情時，仍有 395 個數值差異。例如台灣時間 2026 年 11 月 27 日 09:55 的台積電五分鐘 K，TradingView 記錄 107,000 股，本站記錄 219,000 股。報告保留了兩邊的輸入。[修正前報告](../testdata/pine-site-taiwan-display-20261128-before.json.gz) · [逐棒報告](../reports/pine-taiwan-display.json)

透過個股頁實際套用八支原稿，狀態列與資料視窗均對上 TradingView 的日 K 讀值。七個常數分別傳入 `plot` 時，已用兩站截圖逐色核對圖線和價格標籤出現的位置。密集價格標籤的排列，以及缺少相同分鐘行情的區段均保留待驗證。Pine Screener 欄位已在 2026 年 12 月 7 日以選股器比對通過，見[選股器的兩邊對照](pine-screener.md#兩邊對照階段-d)。[個股頁核對結果](../reports/pine-taiwan-display-legend.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-display.cjs web/dist/pine-preview reports/pine-taiwan-display.json
```

#### v6 台股多段線的頂點與物件名單

在 TradingView「Pine 相容性驗證」版面以 37 份 v6 原稿取得 48 份原生 CSV、一張繪圖截圖及七個診斷。台積電主圖涵蓋日、週、月和六種分鐘 K，另在各週期請求鴻海週 K。兩次重複匯出的日 K 檔案與各自前次逐位元相同。[原稿、圖表設定及匯出清單](../testdata/pine-tv-taiwan-polylines-20261128.json)

台積電日 K 上，腳本以四個頂點建立虛線，改動中間兩個頂點，再以同一組物件建立封閉曲線。本站兩條線各自保留建立時的四個座標，線型及寬度亦已核對。另有七支原稿對照同一根 K 棒內讀取 `polyline.all` 的時機，涵蓋持久變數、重新賦值、清空名單及條件區塊。宣告超出 1 至 100 的多段線上限會收到 `CE10041`。對空名單執行 `array.first()` 會在第 0 根 K 棒、原稿第 20 行收到 `RE10108`。七個診斷的階段、代碼、訊息與位置均已吻合。[頂點原稿](../testdata/pine-tv-taiwan-polylines-20261128-vertices.pine) · [TradingView 原生畫面](../testdata/pine-tv-taiwan-polylines-20261128-vertices-1D.png)

以 300 根日 K 連續建立線條時，已逐棒核對上限 1、3、4、5、10、25、50、100 與預設值。另在上限為 3 的圖上逐棒匯出物件名單。第一條線存入 `var polyline` 時，即使到末棒才讀取，TradingView 和本站都會保留它。只放進陣列時，兩邊都會回收它。台積電日、週、月 K 在回收與手動刪除交錯的原稿中，物件名單數量與首尾識別值也已對上。[持久變數原稿](../testdata/pine-tv-taiwan-polylines-20261128-order-quiet.pine) · [陣列原稿](../testdata/pine-tv-taiwan-polylines-20261128-order-arrayroot.pine)

原有 48 份匯出中，3,593 根次、50,739 個讀值具備相同輸入。歷次修正將差異從 20,514 個減至 93 個，本次全數吻合。11 月 27 日台積電日 K 交錯刪除名單首條線、新線與持久變數中的線時，TradingView 與本站最後均保留 9 條。若計入本站行情與 TradingView 不同的區段，仍有 152 個讀值不同。30 與 60 分主圖各取五根樣本請求鴻海週 K，兩組都缺完整相同輸入，曲線逐像素比對也待驗證。[最早重播](../testdata/pine-site-taiwan-polylines-20261128-before.json.gz) · [上次重播](../testdata/pine-site-taiwan-polylines-20261128-before-collection.json.gz) · [本次逐棒報告](../reports/pine-taiwan-polylines.json)

另在同一版面的台積電日 K 執行 37 份 v6 原稿，保存 40 份 CSV。2026 年 7 月 20 日至 11 月 27 日的 90 根 K 棒，每根都核對開收棒時間、開高低收和排除鉅額交易的成交股數。三次重跑的腳本欄位與行情逐棒相同。其中兩次完整檔案亦相同，另一次的原匯出多掛了一支指標，兩份完整 CSV 都已保留。[原稿、設定與各次匯出](../testdata/pine-tv-taiwan-polyline-collection-20261128.json)

引擎已修正多個持久變數同時持有折線時的回收次序。上限為 3 時，五個變數各自持有一條線，TradingView 和本站在第九次建立後均顯示六條。八條舊線全部由變數持有時，兩邊都會回收最早六條。這組比較也涵蓋同棒建立兩次、一次刪除一至八條、釋放持久變數及部分交易日才畫線。[五個持久變數](../testdata/pine-tv-taiwan-polyline-collection-20261128-r5.pine) · [八個持久變數](../testdata/pine-tv-taiwan-polyline-collection-20261128-r8.pine)

這 40 份匯出的 91,080 個同輸入讀值已全部吻合，修正前有 9,154 個差異。另用四支原稿在本站重送形成中的 K 棒並收棒，16 次運算均重現該棒的歷史輸出。當次 TradingView 版面為休市，真正盤中的逐筆更新與收棒仍待取得相同報價序列。[修正前報告](../testdata/pine-site-taiwan-polyline-collection-20261128-before.json.gz) · [逐棒報告](../reports/pine-taiwan-polyline-collection.json)

另外七支 v6 原稿測試同一根 K 棒內先後建立與刪除、依收盤價更換持久變數，以及保留七條線後手動刪除其中一條。最後一例在 9 月 2 日發現本站晚一根才回收，當天 TradingView 保留 7 條，本站保留 13 條。修正部分回收後的計數，該棒與次棒的 11 個差異已消除。七支原稿共 630 根次、17,190 個讀值均與 TradingView 相符。[七支原稿與圖表設定](../testdata/pine-tv-taiwan-polyline-allocation-20261128.json) · [修正前報告](../testdata/pine-site-taiwan-polyline-allocation-20261128-before.json.gz) · [逐棒報告](../reports/pine-taiwan-polyline-allocation.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-polylines.cjs web/dist/pine-preview reports/pine-taiwan-polylines.json
node --experimental-strip-types web/tests/browser/pine-taiwan-polyline-collection.cjs web/dist/pine-preview reports/pine-taiwan-polyline-collection.json
node --experimental-strip-types web/tests/browser/pine-taiwan-polyline-collection.cjs web/dist/pine-preview reports/pine-taiwan-polyline-allocation.json --allocation
node --experimental-strip-types web/tests/browser/pine-taiwan-polyline-collection.cjs web/dist/pine-preview --check-rollback
```

#### v6 台股日期、時區與回測起點

在 TradingView「Pine 相容性驗證」版面執行 28 份 v6 原稿，保留 41 份圖表 CSV、4 份成交表和 6 個原生診斷。台積電主圖涵蓋日、週、月及六種分鐘 K，另在五種主圖週期向鴻海請求週 K。三次重複匯出與各自的前次檔案逐位元相同。[原稿、輸入與逐次匯出](../testdata/pine-tv-taiwan-timestamps-20261128.json)

本站修正了 `timestamp()` 在夏令時間跳時、重複時刻、曆法切換與日期欄位為 `int(na)` 時的處理。驗證涵蓋紐約與柏林的一小時切換、豪勳爵島的半小時切換，以及台北的歷史時區。紐約秋季回撥的 01:30 對應兩個時刻，原生腳本選用較晚的那一次。日期字串的數字時差、毫秒與動態字串已有原生對照。三種結尾帶 `Z` 的 ISO 時間字串收到編譯錯誤 `CE10275`，無效時區則在第 0 根 K 棒收到 `RE10133`。六個診斷的發生階段、原生位置及訊息均已核對。[日期指標](../testdata/pine-tv-taiwan-timestamps-20261128-calendar.pine) · [曆法邊界原稿](../testdata/pine-tv-taiwan-timestamps-20261128-boundaries.pine)

台積電 300 根日 K 的策略原稿使用台幣結算。以預設起訖日回測共 15 筆，淨損益 −80 元。把起點設為 2026 年 9 月 8 日 09:00 時共 3 筆、−670 元，設為 09:01 時共 2 筆、−720 元。這三組的成交日、價格、數量、損益與其他成交欄位共 280 個值均與原生表相符。另一次修改日期的匯出與 09:01 的圖表及交易明細完全相同，但當時只觀察到日期，該次的確切時間仍待驗證。[策略原稿](../testdata/pine-tv-taiwan-timestamps-20261128-strategy.pine) · [逐棒讀值、逐筆成交與差異](../reports/pine-taiwan-timestamps.json)

逐棒核對本站獨立取得的行情後，有 1,697 根次具備相同輸入。這些 K 棒的 27,454 個讀值包含 626 個缺值，修正前有 1,763 處差異，修正後全數相符。原生行情重播的 30,342 個讀值也全部相符。計入本站輸入相異的區段，仍有 278 個讀值不同。例如 11 月 27 日最後 36 根一分鐘 K 的原生起點為 12:47，本站起點為 12:49。另取最後五根時，兩邊的台積電行情及腳本所用的鴻海週 K 相同，70 個讀值全部吻合。取最後 24 根時，有 15 根具有相同輸入。其餘區段與尚未對照的日期字串格式保留待驗證。[修正前結果](../testdata/pine-site-taiwan-timestamps-20261128-before.json.gz) · [一分鐘跨股原稿](../testdata/pine-tv-taiwan-timestamps-20261128-peer5.pine) · [本站個股頁讀值驗證](../web/tests/browser/pine-workspace.cjs)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-timestamps.cjs web/dist/pine-preview reports/pine-taiwan-timestamps.json
```

#### v6 台股歷史起點、末棒與跨週期讀值

在 TradingView 的「Pine 相容性驗證」版面執行四份 v6 原稿，取得 63 份台積電日、週、月及 1、5、10、15、30、60 分 K 匯出。原稿保留主圖開高低收、成交量及時間，並分別讀取主圖末棒、鴻海日／週 K、台積電盤中一分鐘陣列，以及同商品同週期的資料。五次重複匯出均與前次逐位元相同。[原稿、圖表設定及逐次匯出清單](../testdata/pine-tv-taiwan-chart-endpoints-20261128.json)

台積電日 K 和一分鐘 K 指定計算 13 根時，主圖末棒序號為 12。原稿以 `request.security(syminfo.tickerid, timeframe.period, …, calc_bars_count=17)` 讀取同一資料時，兩張圖的主圖和請求都從序號 0 算到 16。本站依這組輸出修正計算起點，也讓 `last_bar_index[1]` 和 `last_bar_time[1]` 在首根回傳 `na`，其後按歷史位置取值。這批時間 K 的歷史 `bid`、`ask` 都是缺值，逐筆即時報價仍待取得對照。[主圖原稿](../testdata/pine-tv-taiwan-chart-endpoints-20261128-main.pine) · [同商品同週期原稿](../testdata/pine-tv-taiwan-chart-endpoints-20261128-shared.pine)

從本站個股頁以 `2330` 開啟進階分析，將上述兩份原稿各自套用到日 K，末棒圖例的 24 和 15 個讀值均與原生匯出一致。執行時採用商品資料中的 `TWSE:2330`，讓同股請求使用相同的主圖行情。策略幣別預設為「依腳本設定」。在台積電圖表上，未宣告幣別的策略依台幣結算，明訂美元的策略會向本站請求台幣兌美元匯率。[個股頁驗證](../web/tests/browser/pine-workspace.cjs)

用原生行情重播，51,327 個讀值的差異從 5,653 個降為零。另以本站獨立行情核對主圖和請求資料，在相同輸入的 1,056 根次中，23,244 個讀值的差異從 1,920 個降為零，其中 8,860 個為缺值。納入輸入相異的區段後仍有 10,135 個讀值不同。例如設定 300 根週 K 時，原生歷史始於 2021 年 1 月 25 日，本站這批行情始於 8 月 2 日。這些區段保留待驗證。[修正前逐棒結果](../testdata/pine-site-taiwan-chart-endpoints-20261128-before.json.gz) · [各週期、欄位與輸入差異](../reports/pine-taiwan-chart-endpoints.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-chart-endpoints.cjs web/dist/pine-preview reports/pine-taiwan-chart-endpoints.json
```

#### v6 台股營業成本、營收與毛利

在台積電主圖執行 v6 原稿，分別請求台積電、鴻海、環球晶及元大台灣 50 的季報、半年報、年報與近四季資料。原稿同時輸出成本的兩種缺值合併方式、營收、毛利、毛利率及算式殘差。52 份原生匯出涵蓋日、週、月與六種分鐘 K，另用先前的精度原稿在鴻海重跑兩次，兩份匯出都與前次檔案逐位元相同。設定 600 根日 K 時，TradingView 匯出末 300 根的腳本讀值。重播另以原生 Pine Logs 補足起算行情，重疊的 296 根 K 棒已核對時間、開高低收及成交量。[v6 原稿](../testdata/pine-tv-taiwan-revenue-costs-20261128.pine) · [圖表、參數及 54 份匯出紀錄](../testdata/pine-tv-taiwan-revenue-costs-20261128.json)

台積電 2026 年第三季的帳列營業成本是 501,864,634,000 元。把費用附註中的相關折舊及攤銷計入成本，並按欄位定義以負值回傳後，本站的 `COST_OF_GOODS` 與原生讀值同為 −516,896,605,000 元。本站在 11 月 12 日截止時只取得前一季，11 月 13 日可取得第三季。對於僅列出營收及毛利的舊申報，本站也會先核對兩者差額與資料庫的成本金額。若金額修訂，舊申報的可取得日期只適用於已核對的金額。[獨立財報及行情輸入](../testdata/pine-site-taiwan-revenue-costs-20261128-inputs.json.gz) · [修正後的 136 筆本站 API 回應](../testdata/pine-site-taiwan-revenue-costs-20261128-after.json.gz)

2025 年 9 月 2 日至 2026 年 11 月 27 日的台積電日 K 共 300 根。本次腳本 32 欄、9,600 個讀值的差異從 2,117 個降到零。以同一組日 K 核對四檔商品時，台積電、鴻海與環球晶的季報、年報成本及其營收、毛利均相符，0050 的缺值也相符。近四季的成本本身在三檔個股均相符，鴻海的近四季毛利仍有 163 個讀值出現精度差異。鴻海與環球晶半年報成本的最後一筆可見更新分別在 2007 年 12 月及 2014 年 12 月，本站這批財報輸入始於 2021 年 9 月，這兩個半年報前值仍待驗證。[修正前逐棒結果](../testdata/pine-site-taiwan-revenue-costs-20261128-before-replay.json.gz) · [修正後逐棒結果及各欄首筆差異](../reports/pine-taiwan-revenue-costs.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-profit-margins.cjs web/dist/pine-preview reports/pine-taiwan-revenue-costs.json --costs
```

#### v6 台股毛利率、營業利益率與淨利率

在台積電主圖原樣執行三份 v6 腳本，以 `request.financial()` 取台積電、鴻海、環球晶與元大台灣 50 的利潤率、對應金額及營收。59 份 TradingView 匯出涵蓋日、週、月與六種分鐘 K，另保存四次無效請求的原生錯誤。四個商品嚴格請求 `OPERATING_MARGIN` 的 `TTM` 都會報商品解析錯誤。相同設定查 0050 的 `FQ` 則正常執行，整段為 `na`。修正前只有 2 份可在本站跑完，修正後 59 份均可執行，四則錯誤訊息也逐字符合。[v6 原稿、圖表參數及原生輸出](../testdata/pine-tv-taiwan-profit-margins-20261128.json) · [修正前重播](../testdata/pine-site-taiwan-profit-margins-20261128-before-replay.json.gz)

台積電按各期已公布的合併財報核對營業成本、費用中的折舊與攤銷，年度及近四季利潤率用合計金額計算。將分析日期固定在 2026 年 11 月 12 日與 13 日，已驗證本站在取得這一季的完整申報前後提供對應資料。以 2025 年 9 月 2 日至 2026 年 11 月 27 日的本站行情重播，台積電 300 根日 K 的 16,800 個欄位值全數相符。日 K 內請求週 K 的獨立精度腳本，在台積電及環球晶各核對 3,600 個讀值，均相符。[台積電第三季合併財報及費用附註](https://www.sec.gov/Archives/edgar/data/1046179/000104617926000801/a2026q3consolidatedreport-.htm) · [本站財報輸入](../testdata/pine-site-taiwan-profit-margins-20261128-inputs.json.gz)

鴻海的季度毛利率仍有末位數差異。鴻海及環球晶的歷史半年報在 TradingView 有前值可沿用，本站本次輸入缺少相應申報。長週期圖表及部分分鐘 K 也有來源行情或歷史起點差異。報告分列本站行情、兩邊主圖行情及請求週期可核對的棒、以原生行情重播的結果。每個欄位另保存首個有效值、缺值及首筆差異。清單只採用已逐棒對上的商品與期間。[逐棒比對報告](../reports/pine-taiwan-profit-margins.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-profit-margins.cjs web/dist/pine-preview reports/pine-taiwan-profit-margins.json
```

#### v6 台股商品代號選項與跨股行情

在台積電、鴻海、環球晶及元大台灣 50 核對 `ticker.new()` 與 `ticker.modify()` 使用的兩組參數。每組的 `inherit`、`on`、`off` 均可原樣貼入。本站已修正列舉型別、參數別名、比較及跨週期字串缺值的處理。一次請求時間、開高低收、成交量和商品識別碼時，直接在指定的股票與週期取值。修正前，41 次重播有 26 次逾時，32 份型別錯誤原稿全部被接受。修正後，41 次均完成，32 份錯誤原稿的首則訊息與錯誤碼逐一符合 Pine Editor。[原始碼、週期、參數與原生診斷](../testdata/pine-tv-taiwan-equity-ticker-options-20261128.json) · [修正前重播](../testdata/pine-site-taiwan-equity-ticker-options-20261128-before.json.gz)

TradingView 的台積電分鐘主圖與腳本內明確請求的未調整行情有時會有不同收盤價。例如 2026-11-23 10:00 的 60 分鐘 K，主圖收在 1,995，腳本對 `TWSE:2330` 的請求收在 2,000。以另一份 v6 原稿獨立匯出各商品的次級行情後，日、週、月及六種分鐘 K 合計 1,060 根次、41,056 個欄位值逐棒相符。四檔商品各九筆的 Pine Logs 也逐筆對上時間與代號。[匯出次級行情的 v6 原稿](../testdata/pine-tv-taiwan-equity-ticker-options-20261128-control.pine) · [使用主圖作為次級行情的先前重播](../testdata/pine-site-taiwan-equity-ticker-options-20261128-chart-as-peer.json.gz)

使用本站獨立行情時，可核實輸入相同的 771 根次、28,560 個欄位值全數吻合。包含兩邊行情不同的分鐘 K 時有 244 個讀值不同，報告記錄每個案例的可比時間及第一筆行情差異。在個股頁直接貼上同一份原稿，再把請求從台積電日 K 改為鴻海週 K，兩組設定的末棒圖例各 52 欄均與原生輸出一致。本批驗收涵蓋 `backadjustment` 和 `settlement_as_close` 的六個常數，其他商品代號與跨週期函式繼續按各自的行為逐項驗證。[本站逐棒比對與差異](../reports/pine-taiwan-equity-ticker-options.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-equity-ticker-options.cjs web/dist/pine-preview reports/pine-taiwan-equity-ticker-options.json
```

#### v6 財報的計算精度、分鐘 K 歷史與環球晶年結存貨

在台積電日 K 上，`request.financial("TWSE:2330", "CURRENT_RATIO", "FQ")` 的末值為 `2.58413838372454`，在週、月 K 上為 `2.58413838`。把差值乘以一兆，日 K 為 `3724.5397876972675`，週、月 K 為零。原稿內的常數在三種週期都保留原精度。本站在財報實際求值的週期套用精度，因此同一支程式可以在週 K 透過 `request.security()` 取得原精度的日 K 財報，也可以在日 K 取得八位小數的週 K 財報。三份原稿與 87 份匯出涵蓋台積電、鴻海與環球晶。相同設定重複下載時，原始檔均分別保留，並記錄匯出範圍。[原稿、參數及原生 CSV 清單](../testdata/pine-tv-taiwan-financial-precision-20261128.json)

台積電分鐘 K 的 `calc_bars_count` 限制也影響財報請求。實測 1、5、10、15、30、60 分鐘 K，分別在 1,440、288、144、96、48、24 根開始取得季報值，每個週期少一根時均回傳缺值。在 60 分鐘 K 內另外請求週 K 的原稿，167 根時週資料皆為缺值，168 根時最後一根取得週資料。本站也以鴻海和環球晶驗證 60 分鐘 K 的直接財報請求。[逐棒比對與各欄的首個有效值](../reports/pine-taiwan-financial-precision.json)

環球晶 2024 年底的資產負債表存貨為 11,238,246 千元，同份報告附註的預付購料款為 11,440 千元。TradingView 在季報與年報的 `TOTAL_INVENTORY` 都回傳 11,249,686,000 元，日 K 的 `QUICK_RATIO` 為 `1.06420499292964`。本站以原申報組成這兩個欄位。截止日為 2025-02-25 時取上一期，2025-02-26 公布後才取得年結數值。個股頁亦已直接貼上原稿，確認台積電週 K 上的鴻海季報圖例、數值運算及缺值。[環球晶 2024 年合併財報，第 71 頁](https://www.sas-globalwafers.com/wp-content/uploads/2024/05/FY2024_GlobalWafers-Financial-Statement_consolidated-CH.pdf#page=71) · [本站財報 API 快照](../testdata/pine-site-taiwan-financial-precision-20261128-api.json.gz)

以原生 K 棒和本站財報重播，172,561 個讀值的差異從 29,435 個降至零。使用本站獨立行情，確認輸入相同的 55,946 個讀值，差異從 9,211 個降至零。包含所有行情時仍有 31,975 個讀值不同。報告保留各案例兩邊的計算起點、第一筆行情差異、可核對的 K 棒時間及次級來源的涵蓋範圍。一分 K 的 1,439 與 1,440 根交界已有原生結果，本站分鐘歷史的起點仍不同。[修正前重播](../testdata/pine-site-taiwan-financial-precision-20261128-before.json.gz) · [修正後重播](../reports/pine-taiwan-financial-precision.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-financial-precision.cjs web/dist/pine-preview reports/pine-taiwan-financial-precision.json
```

#### v6 台股流動比率、速動比率與股東權益資產比

`request.financial()` 可在本站請求 `CURRENT_RATIO`、`QUICK_RATIO`、`EQUITY_TO_ASSET`。流動比率與速動比率分別使用流動資產及扣除存貨後的流動資產，除以同一期流動負債。股東權益資產比使用歸屬母公司的權益除以總資產。三者的單位都是比率。本站以可核對的申報日限制每個組成科目的可見時間。台積電 2026 年第三季的三項比率在分析日 11 月 12 日仍不可見，11 月 13 日才納入。[本站財報與原始價格輸入](../testdata/pine-site-taiwan-balance-sheets-20261128-inputs.json.gz) · [修正前 API 回應](../testdata/pine-site-taiwan-balance-ratios-20261128-before.json.gz) · [修正後 API 回應](../testdata/pine-site-taiwan-balance-ratios-20261128-after.json.gz)

在 TradingView 的「Pine 相容性驗證」版面執行三份 v6 原稿，共保留 28 次 CSV 匯出與六則原生診斷。用台積電 2025-09-02 至 2026-11-27 的 300 根相同行情逐棒比對。台積電、鴻海、環球晶的季報與年報，三個比率皆以 `barmerge.gaps_on` 與 `barmerge.gaps_off` 重播，合計 10,800 個讀值全部吻合，組成比率的各科目也吻合。台積電半年報及 0050 三種期間另有 7,200 個正確缺值。鴻海及環球晶的半年報在原生圖表仍有歷史值，本站相同期間的財報不足，六組保留待驗證。[三份原稿、圖表設定與原生匯出](../testdata/pine-tv-taiwan-balance-ratios-20261128.json) · [逐棒與診斷比對](../reports/pine-taiwan-balance-ratios.json)

三個欄位各自請求 TTM 時，嚴格模式的錯誤文字與原生一致，開啟 `ignore_invalid_symbol` 的同一份原稿則在 13 根日 K 回傳缺值。一次嚴格請求環球晶三個欄位時，原生先回報速動比率，本站先回報流動比率。修正週、月 K 精度與分鐘 K 計算範圍後，這批 28 次匯出的 84,147 個讀值，差異從 8,391 個降至 6,339 個。相同 K 棒仍有 6,309 個差異，均來自鴻海與環球晶的早期半年報。六則原生診斷有五則一致。[前次量測](../testdata/pine-site-taiwan-financial-precision-20261128-prior-ratios.json.gz) · [逐棒報告與每欄首筆差異](../reports/pine-taiwan-balance-ratios.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-balance-ratios.cjs web/dist/pine-preview reports/pine-taiwan-balance-ratios.json
```

此指令重建報告，尚有差異時回傳狀態 1。

#### 台積電與鴻海 v6 圖表執行模式

在已登入的「Pine 相容性驗證」版面執行原稿，分別在台積電、鴻海主圖呼叫 `request.security("TWSE:2317", "1W", …)`。原生指標以固定繪圖標題保留兩個模式常數的字串 `chart`、`alert`，以及三個警報頻率常數的字串。圖表中的 `runtime.calculation.mode` 是 `simple string`。用它初始化 `const string` 或作為 `plot()` 的固定標題時，本站重現了 Pine Editor 的錯誤文字、行列與代碼 CE10127、CE10123。此批資料取自圖表，警報伺服器的執行模式和通知頻率仍待核對。[四份原稿、原生匯出及編譯診斷](../testdata/pine-tv-taiwan-calculation-modes-20261128.json) · [TradingView 語言參考](https://www.tradingview.com/pine-script-reference/v6/#var_runtime.calculation.mode)

修正前，舊引擎在所有 17 組圖表重播都因讀取執行模式失敗而中止。修正後，同一批 TradingView 行情的 17,288 個逐棒讀值全部吻合，含重新切回台積電日 K 的重複匯出。用本站行情重播，可確認主圖與次級週線輸入相同的 12,192 個讀值全部吻合。台積電日 K 的策略在 13 根和 300 根設定各有 3 筆和 75 筆模擬成交，進出場日期、價格、數量、損益與逐筆明細均相符。[修正前報告](../testdata/pine-site-taiwan-calculation-modes-20261128-before.json.gz) · [修正後逐棒與逐筆報告](../reports/pine-taiwan-calculation-modes.json)

六種分鐘 K 的本站原始量價仍有差異。鴻海 300 根週 K 的原生起點早於本站日行情。若包含這些不同輸入，共有 746 個讀值不同。報告保留所有比較結果，以及各案例第一筆輸入差異。最初匯出視窗選到第一張圖，其檔名與雜湊另記在原生資料清單。採用的 17 份圖表 CSV 均來自第二張圖。[本站鴻海歷史行情](../testdata/pine-site-taiwan-calculation-modes-20261128-prices.json.gz)

另在 Pine Editor 直接執行一份 v6 函式庫，用兩個匯出函式讀取圖表模式。台積電、鴻海各 300 根日 K 的開高低收、股數及起訖時間均與本站相同。舊引擎在直接執行及匯入時都因讀取模式失敗而中止。修正後，本站直接執行這份函式庫，五個欄位共 3,000 個逐棒讀值與原生 CSV 一致，包含整欄的缺值。本站以指定版號匯入同一份原稿時，也重現了這五欄。TradingView 的原生對照來自函式庫自身的圖表。[函式庫與兩份原生匯出](../testdata/pine-tv-taiwan-calculation-modes-20261128-library.json) · [修正前診斷](../testdata/pine-site-taiwan-calculation-modes-20261128-library-before.json.gz) · [修正後重播報告](../reports/pine-taiwan-mode-library.json)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-calculation-modes.cjs web/dist/pine-preview reports/pine-taiwan-calculation-modes.json
node --experimental-strip-types web/tests/browser/pine-taiwan-mode-library.cjs web/dist/pine-preview reports/pine-taiwan-mode-library.json
```

重播指令會核對參數、標題、逐棒數值、成交和原生診斷，並在缺少相同輸入或結果有差異時回傳狀態 1。

#### 台積電 v6 成交量指標與圖表參數

2026 年 11 月 28 日在已登入的「Pine 相容性驗證」台積電版面開啟 Pine Editor，新增指標的樣板使用 `//@version=6`。同一份原稿繪出 11 個量價指標，以及棒序、收盤時間、成交股數三個對照欄位。先以 20 期、300 根計算棒執行，再從指標設定改為 5 期、13 根計算棒。日、週、月及 1、5、10、15、30、60 分鐘 K 各保留兩組原生結果。兩次切回日 K 後重新匯出的 CSV 均與各自首次匯出逐位元組相同。[原稿、設定與 20 次原生匯出](../testdata/pine-tv-taiwan-volume-indicators-20261128.json)

修正 OBV 與價量趨勢指標在第一根棒的缺值、正負成交量指標等函式過早取整，以及 VWMA 計算兩個移動平均再相除的順序。以 TradingView 匯出的相同 K 棒重播原稿和參數變更，39,438 個讀值的差異從 13,012 個降至零。使用本站獨立行情時，11,786 個可核對讀值的差異從 1,712 個降至零，包含台積電 300 根日 K 以及 13 根的日、週、月 K 的全部輸出。[修正前重播](../testdata/pine-site-taiwan-volume-indicators-20261128-before.json.gz) · [修正後逐棒報告](../reports/pine-taiwan-volume-indicators.json)

從個股頁開啟「進階分析」並貼上同一份原稿後，已在圖表中把兩個參數從 20 期、300 根改成 5 期、13 根。兩組設定各 14 個日 K 末棒圖例讀值均與原生匯出相符，包含縮短歷史後月 VWAP 顯示的缺值。[個股頁瀏覽器測試](tests/browser/pine-workspace.cjs)

本站截至 2026-11-27 有 1,294 根台積電日 K，分鐘 K 端點的 91 天查詢範圍內有 19 個交易日的官方分鐘資料。300 根週 K 與月 K 的原生起點早於本站歷史。部分分鐘 K 的價格或成交量不同。例如 11 月 27 日 09:37 的一分 K，原生成交 71,000 股，本站為 72,000 股。同期間本站的 `TaiwanStockPriceTick` 查無台積電逐筆成交紀錄。逐棒報告列出相符時間與從起點連續相符的棒數。累計指標只採計從計算起點開始輸入完全相同的區間。各棒獨立計算的 III、WVAD 則能逐棒驗證。其他股票和即時更新仍待驗收。[本站日 K 快照](../testdata/pine-site-taiwan-volume-indicators-20261128-prices.json.gz) · [六種分鐘 K 的本站 API 回應](../testdata/pine-site-taiwan-volume-indicators-20261128-api.json.gz)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-volume-indicators.cjs web/dist/pine-preview reports/pine-taiwan-volume-indicators.json
```

這個指令會寫出兩種行情來源的逐棒結果。任一組仍缺相同輸入或仍有讀值差異時，回傳狀態 1。

#### 台積電 v6 帳戶幣別、手續費及取消訂單

在「Pine 相容性驗證」版面執行 v6 原稿，保存 12 份原生圖表 CSV、10 份採用的交易清單及兩則原生錯誤訊息。涵蓋 2025-09-02 至 2026-11-27 的 300 根台積電日 K，每根棒的開收時間、開高低收及成交股數都與本站逐棒相同。台幣帳戶、使用圖表幣別及明寫 `currency.NONE` 的六次重播，39,600 個讀值及 376 筆交易均相符，包含一次重複匯出。修正前有 2,250 個讀值不同。兩次切換策略後，TradingView 首先下載了上一份美元策略的交易表，兩份原檔均已保留，採用的台幣交易表另經畫面末筆成交與 CSV 幣別核對。[原稿與各次匯出](../testdata/pine-tv-taiwan-account-currency-20261128.json) · [修正前報告](../testdata/pine-site-taiwan-account-currency-20261128-before.json.gz)

台股使用美元帳戶時，`strategy.convert_to_symbol()` 以同一筆台幣兌美元匯率做除法。例如末棒的匯率是 0.03034，每美元可換 32.95978905735004 台幣，當日獨立報價的美元兌台幣是 32.939。指標限制計算 300 根時，最早 23 根的匯率是缺值。另一份原稿計算 650 根後匯出同一段 300 根，補齊了策略內部計費用到的 23 天。四份美元策略以對應的原生匯率、本站行情重播，27,000 個讀值與 300 筆交易都相符，涵蓋取消進出場單、開收盤成交、損益、最大浮盈浮虧、百分比及每股固定手續費。修正前有 9,584 個讀值及 887 個交易明細欄位不同。[逐棒與逐筆報告](../reports/pine-taiwan-account-currency.json) · [TradingView 策略規格](https://www.tradingview.com/pine-script-docs/concepts/strategies/)

另外讓所有美元原稿共用同一段較長的原生匯率歷史。兩份沒有明寫匯率請求的手續費策略仍全部相符。兩份明寫請求的策略及匯率指標在最早 23 根提前取得匯率，連同後續累計損益，共有 983 個逐棒讀值及 31 個交易明細欄位與 TradingView 不同。報告保留三組共用歷史的結果。這段歷史取自台股交易日，原生要求的完整外匯交易日序列及回溯起點仍待核對。[兩份匯率原稿與原生匯出](../testdata/pine-tv-taiwan-account-currency-20261128.json) · [共用歷史逐棒明細](../reports/pine-taiwan-account-currency.json)

兩個方向的台美匯率在本站均未登錄，直接使用本站資料會回報資料來源缺口。另已逐棒核對直接使用 `strategy.account_currency`、先存入變數與經過字串運算的結果。省略帳戶幣別或明寫 `currency.NONE` 時，直接把帳戶幣別傳給嚴格的匯率請求，兩份原稿都已重現 TradingView 的錯誤訊息。重播程式會保存所有案例，有來源缺口或數值差異時回傳狀態碼 1。[本站匯率登錄快照](../testdata/pine-site-taiwan-account-currency-20261128.json) · [重播程式](tests/browser/pine-taiwan-account-currency.cjs)

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-account-currency.cjs web/dist/pine-preview reports/pine-taiwan-account-currency.json
```

#### 台積電 v6 繪圖陣列、通道與分鐘 K

在 TradingView 的「Pine 相容性驗證」版面執行五份 v6 原稿，保存 20 次圖表匯出。台積電 2025-09-02 至 2026-11-27 的 300 根日 K 上，六種繪圖與色彩陣列的長度、初始值、缺值，以及透過同一線條、方框或標籤參照讀回的座標都對上。通道腳本核對重建同一對線、交換兩線順序及刪除共用邊界後的填色帶清單。兩份日 K 腳本合計 12,300 個讀值完全相符。另在日、週、月及六種分鐘 K 切換週期，保存最後 13 根 K 棒的通道與座標。切回日 K 再匯出，兩份 CSV 完全相同。逐棒讀值可驗證座標、參照與物件數量，填色外觀仍待核對。[五份原稿與原生匯出](../testdata/pine-tv-taiwan-drawing-arrays-20261128.json) · [逐棒報告](../reports/pine-taiwan-drawing-arrays.json)

用 `request.security_lower_tf()` 取得一分 K 的開收時間、開高低收與成交股數，在六種分鐘 K 各比較 13 根主圖棒。TradingView 擴大範圍後匯出 788 根一分 K，其中最後 300 根與第一次匯出逐根一致。78 根主圖棒的子棒數量、起訖時間、量價彙總與順序檢查值都對上原生輸出。本站資料有 30 根主圖棒連同全部子棒的量價一致，420 個逐棒讀值全部吻合。[低週期請求原稿](../testdata/pine-tv-taiwan-drawing-arrays-20261128-intrabar-inputs.pine) · [TradingView 跨週期請求規格](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/)

全部案例含日 K 複驗，以原生行情重播的 15,732 個讀值皆相符。換用獨立取得的本站行情，能確認輸入相同的 13,908 個讀值全部一致。六種分鐘 K 合計有 38 個相異的主圖量價欄位，例如 11 月 27 日 12:55 的五分 K，TradingView 收 2,170 元、477,000 股，本站收 2,165 元、801,000 股。整段一分 K 另有 96 個量價欄位不同，還有 16 個時點僅本站有棒。完整本站重播共有 218 個輸出與原生匯出不同。報告保留這些差異，涉及跨棒狀態的案例只採計從首棒開始輸入相同的區段。[分鐘 K API 回應](../testdata/pine-site-taiwan-drawing-arrays-20261128-api.json.gz) · [重播程式](tests/browser/pine-taiwan-drawing-arrays.cjs)

在專案根目錄執行下列指令可重建報告。有行情或輸出差異時，程式仍寫出完整明細並以狀態碼 1 結束。

```sh
node --experimental-strip-types web/tests/browser/pine-taiwan-drawing-arrays.cjs web/dist/pine-preview reports/pine-taiwan-drawing-arrays.json
```

#### 台股資產負債表

在台積電 2025-09-02 至 2026-11-27 的 300 根日 K 上，用 v6 原稿請求台積電、鴻海、環球晶及 0050 的季報、半年報與年報。每份原稿讀取 16 個資產負債表欄位，同時繪出 `barmerge.gaps_on` 和 `barmerge.gaps_off`。本站先逐棒核對台積電的開收時間、開高低收與成交股數，再把獨立取得的本站財報交給同一份原稿。192 組「商品、欄位、期間」中，兩種 gaps 逐棒相符的組合從最初的 80 組提升至 142 組，本次達到 **160 組**。126,000 個讀值包含 115,200 個財報值與 10,800 個圖表對照值。三次重播的差異依序為 33,255、14,730、9,258 個，原生 CSV 保留逐棒讀值，重播報告列出每欄的首筆差異。[20 份原稿及原生匯出](../testdata/pine-tv-taiwan-balance-sheets-20261128.json) · [逐棒報告](../reports/pine-taiwan-balance-sheets.json)

另用三份原稿透過 `input.symbol` 選取台積電、鴻海、環球晶，同時請求六個財報欄位的 FQ、FY，以預設的嚴格模式執行。前後兩批 TradingView 匯出有 18,000 個相同商品、欄位、期間與 gaps 的讀值可交叉核對，全部一致。鴻海的現金、現金與短期投資、存貨、發行溢價、保留盈餘及不動產廠房設備六欄，在兩個期間逐棒相符。鴻海 2026 年第三季的不動產廠房設備包含 654,971,674 千元的帳面金額、64,663,926 千元的使用權資產及 10,807,601 千元的預付設備款。[鴻海合併報告、頁碼及金額](../internal/httpapi/pine_balance_components.json) · [鴻海 v6 原稿](../testdata/pine-tv-taiwan-balance-sheets-20261128-components-2317.pine)

三家公司的 FQ、FY 現金及保留盈餘均已逐棒對上。將報表中的發行溢價、未分配盈餘和權益變動依發行人分開計算後，台積電與鴻海的 FQ、FY 發行溢價也相符。環球晶的年報存貨加回預付給母公司的購料款，2024 年底為 11,440 千元，2025 年底為零。各筆附註依完整申報的公開日生效。[台積電合併報告](https://www.sec.gov/Archives/edgar/data/1046179/000104617926000801/a2026q3consolidatedreport-.htm) · [三家公司各期科目與出處](../internal/httpapi/pine_balance_components.json)

仍有四組季報請求待釐清。台積電 2026 年第三季的現金與短期投資差 19,384 千元，等於該期流動避險金融資產。環球晶 2025 年第三季的同一欄差 2,936,606 千元，等於三個月以上定存。環球晶的發行溢價有兩季差額等於受贈資本，不動產廠房設備有三季差額等於預付設備款。其他季度對這些科目的處理並不一致，這四組保留待驗證。三份新增原稿共核對 26,100 個讀值，尚有 434 個差異。[逐欄結果與日期](../reports/pine-taiwan-balance-sheets.json)

台積電第三季現金及約當現金 3,621,893,991,000 元，固定分析日到 2026-11-12 時僅能讀到第二季，11 月 13 日才可取得第三季。台積電與環球晶的非流動負債以同一期申報的總負債和流動負債核對。鴻海另用同一期附註扣除遞延政府補助，再按原生序列的百萬元精度相減。三檔公司的非流動負債季報與年報，在這 300 根日 K 的兩種 gaps 均相符。[本站原始科目、修訂及交易日](../testdata/pine-site-taiwan-balance-sheets-20261128-inputs.json.gz) · [申報金額與出處](../internal/httpapi/pine_balance_sheet_filings.json) · [鴻海財報附註](../internal/httpapi/pine_honhai_financial_notes.json)

另用五份長歷史原稿檢查起算日。原生引擎自 1994-09-05 起算，匯出末 300 棒，本站快照缺少前面的 7,555 棒。四組長、短歷史共同的 38,400 個財報值中，有 46 個 `gaps_on` 值在短原稿的第一棒不同。原生現金時點原稿顯示，鴻海半年報沿用 2007-12-31 的資料，環球晶沿用 2014-12-31 的資料。本站的資產負債表自 2021 年第三季起收錄。這兩筆較早的資料只作歷史參考，2021 年以後依賴這兩筆前值的輸出保留待驗證。台積電半年報及 0050 的三個期間均已核對這 300 棒的缺值。[長歷史與短歷史重播紀錄](../reports/pine-taiwan-balance-sheets.json)

在台積電 2025-09-02 至 2026-11-27 的 300 根日 K，三份 v6 策略分別使用次棒開盤成交、收盤成交並收取 0.1% 手續費，以及盤中停利停損。逐棒核對持倉、損益、權益，以及策略權益的最大回撤與最大增幅（金額及百分比）。2025-09-12 收盤以每股 1,260 元加碼兩股，手續費為 2.52 元。下一根日 K（9 月 15 日）的原生最大回撤因此從 3.48 元增加到 6 元。修正收盤成交後的費用取值時點，原先 31 根 K 棒有 62 個金額及百分比讀值超過 0.0000000001 的重播容差，修正後降為零。

在這三份策略中，本站重播與 TradingView 匯出的 12,600 個逐棒值已全部相同，原先有 1,582 個末位差異。139 筆模擬交易的 1,940 個檢查也相符，其中包含三次筆數核對，交易清單的金額按原生匯出的兩位小數核對。這次驗證涵蓋已收日 K 的進場、加碼、分批平倉、反轉及停利停損。盤中即時重算仍待驗證。[三份原稿與原生匯出](../testdata/pine-tv-taiwan-equity-extremes-20261128.json) · [手續費取值時點修正前](../testdata/pine-site-taiwan-equity-extremes-20261128-before.json.gz) · [逐棒結果與成交](../reports/pine-taiwan-equity-extremes.json)

另在 Pine Editor 執行三份加入診斷欄位的 v6 原稿，每份 26 欄。原稿先在 Pine 內將未實現損益和均價公式相減，也將權益百分比與不同計算順序的結果相減，再放大差值。在停利停損策略第 14 根 K 棒，原生未實現損益為 99.99999999999977 元。含手續費策略在 2026-05-08 部分平倉後，兩筆未平倉交易的進場費用合計為 8.37 元。本站修正了持倉成本、費用分配、百分比的運算順序與 v6 變數重新賦值的精度。修正前 23,400 個值中有 2,653 個差異，修正後全數相同，包含 3,777 個缺值。兩次匯出共用的 14 欄及逐筆交易內容也已核對相同。[診斷原稿、圖表設定與原生匯出](../testdata/pine-tv-taiwan-equity-arithmetic-20261128.json) · [修正前重播](../testdata/pine-site-taiwan-equity-arithmetic-20261128-before.json.gz) · [修正後逐棒報告](../reports/pine-taiwan-equity-arithmetic.json)

布林常數也有會改變成交的台股原生對照。同一個 2025-09-04 訊號，`process_orders_on_close=true` 時以當日收盤 1,160 元成交，設為 `false` 時以翌日開盤 1,175 元成交。排序方向常數另以 16 根台積電日 K 的 Pine Logs 核對。對陣列 `[2, na, 1, 2]`，`array.sort_indices()` 的升冪索引為 `[2, 0, 3, 1]`，降冪為 `[1, 3, 0, 2]`，兩個相同數值和缺值的位置均與本站一致。[原生策略交易](../testdata/pine-tv-taiwan-equity-extremes-20261128.json) · [陣列原稿與 Pine Logs](../testdata/pine-tv-taiwan-arrays-20261125.json) · [本站逐棒索引](../reports/pine-taiwan-arrays.json)

台積電同一批 300 根已收日 K 也核對了保證金不足時的強制平倉。三種設定都以 25% 多空保證金下單，分別使用次棒開盤成交且免手續費、收盤成交收取 0.1%，以及提高本金至 12,345,678,901 元並收取 0.123456789%。三種設定共產生 209 筆交易，含 109 次強制平倉。另一次在大額策略加入逐筆金額輸出，兩次原生匯出的交易清單及共用的 28 個圖表欄位相同。四份原稿共 33,900 個逐棒值，修正每股費用、部分平倉的費用分攤及現金結餘後，差異由 9,032 降為零。[四份策略、圖表設定與原生匯出](../testdata/pine-tv-taiwan-margin-calls-20261128.json) · [修正前重播](../testdata/pine-site-taiwan-margin-calls-20261128-before.json.gz)

大額策略第一筆獲利在 TradingView 交易清單 CSV 顯示為 3,975,069,400 元，Pine 腳本取得的值為 3,975,069,417.88 元。本站交易明細逐筆與原生腳本的損益、手續費、最大不利與最大有利變動比對，68 筆已平倉及 1 筆未平倉共 276 個金額完全相同。在個股頁重播到 2026-04-17，商品資料使用前一交易日收盤價 2,085 元決定跳動單位，0.1% 手續費策略的強制平倉門檻價（`strategy.margin_liquidation_price`）與原生圖表同為 1,950 元。這組對照使用一般交易時段及已收日 K，盤中行情更新後的強制平倉仍待驗證。[逐棒及逐筆金額報告](../reports/pine-taiwan-margin-calls.json) · [個股頁驗收](tests/browser/pine-workspace.cjs)

四份 v6 原稿在台積電 2025-09-02 至 2026-11-27 的 300 根日 K 核對 `request.financial()` 的 `TOTAL_SHARES_OUTSTANDING`。台積電季報與年報、鴻海與環球晶季報、台積電半年報與 0050 季報的缺值，以及時間、成交量等對照欄，共 9,000 個逐棒值完全相同。環球晶有 40 根 K 棒的股數在原生引擎中為 `528113000.00000006`，原稿把它與整數相減再放大十億倍，本站也得到相同的結果。首次重播有 300 個 `syminfo.shares_outstanding_total` 商品資料讀值缺少本站對應值，後續使用同一份原稿與四家公司股本資料重播時已逐棒相符。台積電 21 期股數使用本站股本、庫藏股與申報附註，固定分析日為 2026-11-12 時僅可見 20 期，翌日才納入 2026 年第三季。[四份原稿及原生匯出](../testdata/pine-tv-taiwan-common-shares-20261128.json) · [首次逐棒報告](../reports/pine-taiwan-common-shares.json) · [後續重播報告](../reports/pine-taiwan-profile-capital.json) · [申報與來源](../internal/httpapi/pine_tsmc_common_shares.json)

在台積電日 K 核對了 v6 的 56 個 `currency.*` 常數。原稿將每個常數的字串值放進曲線名稱，並用它選取開盤、最低或收盤價。2025-09-02 至 2026-11-27 的 300 根已收日 K，兩邊的開高低收、成交股數、開收盤時間皆相同。56 個名稱、16,800 個價格輸出，以及 900 個收盤時間、成交量與棒序號輸出全部相符。從個股頁貼上原稿後，最後一棒的 59 個圖例讀值亦與原生匯出一致。`request.currency_rate()` 的匯率資料另列驗收。[原稿及原生匯出](../testdata/pine-tv-taiwan-currency-codes-20261128.json) · [逐棒報告](../reports/pine-taiwan-currency-codes.json)

兩支台積電 v6 繪圖原稿已在 299 根相同已收日 K 重播。3,289 個逐棒值包括 704 個缺值，全數相符。另以 TradingView 圖像核對折線、階梯、菱形和不透明度，並從個股頁讀取 2026-11-26 的全部 11 個圖例值。[v6 逐棒與圖像比對](../reports/pine-taiwan-candle-paths-v6.json) · [個股頁圖例與建置版本](../reports/pine-taiwan-candle-paths-v6-legend.json)

在台積電日 K 用 v6 原稿請求鴻海、環球晶、0050 日 K 及台積電週 K，首次重播 2025-09-02 至 2026-11-27 的 300 根主圖 K 棒時，公司流通股數、自由流通股數、股東人數及由股數計算的市值在相同行情下共有 3,768 筆差異。0050 的公司股數在兩邊均為缺值。[v6 原稿及 TradingView 匯出](../testdata/pine-tv-taiwan-issuer-equity-20261128.json) · [首次逐棒報告](../reports/pine-taiwan-issuer-equity.json)

截至分析日 2026-11-27，`syminfo.shareholders` 在鴻海為 725,412 人、環球晶為 38,244 人、台半為 64,891 人，各自有發行人年報及本站同時期的股本紀錄可核對。用這三筆資料重跑前述 v6 原稿，1,499 個股東人數讀值中的差異從 942 筆降至 342 筆，原稿全部欄位的差異降至 3,168 筆。尚未取得早於這個分析日的原生商品資料快照。固定在更早的分析日時，本站保留缺值。[年報與股本紀錄出處](../internal/httpapi/pine_shareholder_disclosures.json) · [本站股本快照](../testdata/pine-site-taiwan-holder-register-20261128.json) · [修正前後逐棒報告](../reports/pine-taiwan-holder-profiles.json)

同一份 v6 原稿也分別套用在台半（5425）與台積電（2330）日 K，各取 300 根已收 K 棒。台半圖的 14,692 個相同輸入讀值全部相符，包含鴻海週 K 的 42 個有效股東人數及其餘 258 個缺值。台積電圖的 14,692 個讀值中有 300 筆差異。TradingView 對兩家公司的主圖都回傳 64,891 人，能以年報核對該人數的發行人為台半，台積電仍待驗證。兩張圖皆另記 0050 於 2025-11-21 的成交量差異，交易所與本站為 327,691,489 股，TradingView 為 327,691,490 股。該根 0050 的讀值未計入相同輸入的統計。[Pine 原稿、圖表設定與兩份 TradingView 匯出](../testdata/pine-tv-taiwan-holder-profiles-20261128.json) · [個股頁圖例](../reports/pine-taiwan-holder-profiles-legend.json) · [證交所日成交資料](https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY?date=20251121&stockNo=0050&response=json)

台積電（2330）的 Pine v5、v6 策略以同一批 300 根日 K 核對逐筆成交價、時間、手續費、損益、持倉資金，以及持倉期間最大有利與不利變動。TradingView 的八份原稿涵蓋零手續費、成交額的 0.2%、每筆委託固定 12.5 元，以及在腳本內放大金額差的精度檢查。每份原稿均比對 2025-09-02 至 2026-11-27 的開高低收、成交股數、開收盤時間及六筆持倉或平倉紀錄。[原稿、圖表設定、圖表及交易匯出](../testdata/pine-tv-taiwan-trade-values-20261128.json)

例如以 2,300 元買三股、首次平倉一股，固定手續費按成交量分攤。該股的最大不利變動為 284.1666667 元，仍持有兩股的最大不利變動為 568.3333333 元。兩邊的百分比同為 12.332730560591346%。將策略回傳的金額減去參考金額，再乘十億，TradingView 原稿在分批平倉當棒回傳零。修正後本站在同一棒也回傳零。八份原稿共核對 136,800 個逐棒值及 656 個交易欄位，逐棒最大絕對差小於 0.000000000001，交易金額依 TradingView 明細匯出的兩位小數核對。[修正前重播](../testdata/pine-site-taiwan-trade-values-20261128-before.json) · [逐棒結果與逐筆明細](../reports/pine-taiwan-trade-values.json)

TradingView 在 Pine v5 加入逐筆進出場價與時間。對 `strategy.opentrades.entry_price()`、`strategy.opentrades.entry_time()` 和 `strategy.closedtrades.exit_price()`，本站已在 Pine Editor 各自執行 v1、v2、v3、v4 原稿，保留十二份編譯診斷。v1 指向第 1 行第 1 欄，v2 至 v4 在這些原稿中指向第 3 行第 1 欄。同一程式內有多個無效呼叫時，清單只採計原生編譯器實際指出的函式。其餘逐筆函式的舊版診斷及盤中重算仍逐項待核對。[Pine v5 官方版本紀錄](https://www.tradingview.com/pine-script-docs/v5/release-notes/#october-2021) · [原生診斷與各版本原稿](../testdata/pine-tv-taiwan-trade-values-20261128.json)

從台積電個股頁貼上這批原稿後，已核對 456 個收盤圖例值、48 筆交易的損益、手續費與最大有利／不利變動，以及十二份舊版編譯錯誤。個股交易清單以帳戶幣別顯示金額，最大不利變動以負值顯示。[個股頁瀏覽器驗收](tests/browser/pine-workspace.cjs)

```sh
node --experimental-strip-types scripts/pine-taiwan-trade-values.cjs web/dist/pine-preview reports/pine-taiwan-trade-values.json
node --experimental-strip-types scripts/pine-taiwan-equity-extremes.cjs web/dist/pine-preview reports/pine-taiwan-equity-extremes.json
node --experimental-strip-types scripts/pine-taiwan-equity-extremes.cjs web/dist/pine-preview reports/pine-taiwan-equity-arithmetic.json pine-tv-taiwan-equity-arithmetic-20261128.json
node --experimental-strip-types scripts/pine-taiwan-equity-extremes.cjs web/dist/pine-preview reports/pine-taiwan-margin-calls.json pine-tv-taiwan-margin-calls-20261128.json
```

台積電（2330）的 Pine v5、v6 策略已核對逐筆交易的委託名稱、備註和成交棒。腳本指定空字串時，進場備註沿用委託名稱。停利、停損及移動停損的專用備註為空時，出場訊號沿用該筆委託的一般備註。只含兩個空格的備註會保留兩個空格。個股頁交易明細顯示每筆成交的進場與出場訊號。[六版原稿、圖表設定及原生交易清單](../testdata/pine-tv-taiwan-trade-records-20261127.json)

六份策略各使用 2025-09-02 至 2026-11-27 的 300 根日 K，含分批平倉、停利、停損、空單及期末持倉。兩筆移動停損分別以 2,260 元和 2,370 元成交，原生明細的訊號依序為 `Base` 和 `SL`。修正前共測得 204 個逐棒差異及 6 個交易欄位差異。修正後 50,400 個逐棒值及 420 個交易欄位均與 TradingView 相符。[修正前重播](../testdata/pine-site-taiwan-trade-records-20261127-before.json) · [逐棒與逐筆報告](../reports/pine-taiwan-trade-records.json)

從個股頁貼上同一批原稿，已核對 168 個收盤圖例值及 36 筆交易的進出場訊號。舊版對 `strategy.closedtrades.exit_comment()` 的原生診斷也已核對，v1 指向第 1 行第 1 欄，v2 至 v4 指向原稿第 3 行第 1 欄。其他交易設定與盤中重算保留待驗證。[個股頁驗收程式](tests/browser/pine-workspace.cjs)

```sh
node --experimental-strip-types scripts/pine-taiwan-trade-records.cjs web/dist/pine-preview reports/pine-taiwan-trade-records.json
```

台積電（2330）2026 年第三季的財報有兩個稀釋加權平均股數。TradingView 的季度 `DILUTED_SHARES_OUTSTANDING` 顯示九個月欄的 25,931,693,000 股。季度稀釋 EPS 與採用三個月欄的 25,931,952,000 股算出的 29.4256 元相符。本站用財報的申報時間、期間和歸屬母公司淨利核對這筆資料。九個月欄的對應自首次有原生紀錄的分析日 2026-11-25 起適用，更早分析日的 TradingView 取值仍待核對。[台積電第三季財報附註 25](https://www.sec.gov/Archives/edgar/data/1046179/000104617926000801/a2026q3consolidatedreport-.htm) · [本站財報 API 紀錄](../testdata/pine-site-tsmc-filing-shares-20261127-api.json)

在 TradingView 用 Pine v4 的 `financial()` 及 v5、v6 的 `request.financial()` 執行原稿後，以相同台股行情重播 2025-09-02 至 2026-11-27 的 300 根日 K。三版共 9,000 個欄位值相符，含 2,655 個缺值。在個股頁貼上同樣的原稿，收盤讀值共 30 個相符。Pine v1 至 v3 對 `financial()` 的未宣告錯誤，本站也核對了原生訊息、行與欄。[六版原稿、原生輸出與圖表設定](../testdata/pine-tv-tsmc-filing-shares-20261127.json) · [逐棒報告](../reports/pine-tsmc-filing-shares.json)

另用同一張原生圖表核對歷史起點。預設圖表在 9 月 2 日可以讀到 9 月 1 日的收盤價 1,165 元與成交 22,866,319 股，當日稀釋股數的 `gaps_on` 為缺值。限制 `calc_bars_count=300` 時，9 月 2 日成為首棒，`gaps_on` 帶入最近一筆已公布的 25,928,877,000 股，前一根的量價為缺值。兩種設定均已重播。預設圖表當日的 `bar_index` 為 7,555，本站對照資料從前一交易日開始，這組只核對索引增量。限 300 棒時兩邊均從 0 開始。補齊前一根行情後，修正前的三個版本各留下 41 個稀釋股數差異。[修正前的同輸入重播](../testdata/pine-site-tsmc-filing-shares-20261127-previous.json)

台積電（2330）的歷史日 K 已逐棒核對 Pine v1 至 v6 的 `plotarrow()`。六份原稿都畫出當日收盤與開盤的差值，並將反向箭頭右移一根 K 棒。2025-09-02 至 2026-11-27 的 300 根交易日 K 棒逐一比對時間與開高低收，再核對兩欄箭頭和一欄原始價差。六個版本共 5,400 筆結果相符，含 198 個缺值。箭頭的像素高度、其他位移與盤中更新仍待原生對照。[原稿、圖表設定與原生匯出](../testdata/pine-tv-taiwan-price-arrows-20261127.json) · [逐棒比對報告](../reports/pine-taiwan-price-arrows.json)

11 月 27 日，台積電的 Pine v6 原稿算出反向箭頭值 −35，並將它右移一個交易日。當天的 TradingView 匯出欄位是從前一棒移來的 +5。滑鼠離開圖表時，收盤圖例顯示最新算出的 −35。逐棒重播與個股頁測試分別核對這兩個讀值。[原生收盤圖例與匯出](../testdata/pine-tv-taiwan-price-arrows-20261127.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-price-arrows.cjs web/dist/pine-preview reports/pine-taiwan-price-arrows.json
```

在台積電（2330）日 K 上請求環球晶（6488），再在請求內以 `syminfo.main_tickerid` 讀取收盤價，Pine v6 會取回台積電收盤價。`syminfo.tickerid` 則取得環球晶收盤價。11 月 26 日在本站個股頁貼上原稿，兩者分別為 2,145 元、518 元。把相同原稿貼到環球晶主圖，兩者依序為 518 元、2,145 元。[兩份 TradingView 原生匯出與原稿](../testdata/pine-tv-taiwan-nested-ticker-20261127.json)

兩檔股票各有 299 根日 K 的開高低收、成交股數與起訖時間一致，涵蓋 2025 年 9 月 2 日到 2026 年 11 月 26 日。每根比較 14 個輸出，共 8,372 個值全數相符。Pine v1 至 v5 的五份原稿也已逐一核對未宣告名稱的錯誤文字與位置。[本站逐棒結果](../reports/pine-taiwan-nested-ticker.json) · [修正前結果](../testdata/pine-site-taiwan-nested-ticker-20261127-before.json)

11 月 27 日收盤的首次快照保留了四個成交量缺值。以證交所的單一證券、股票組合及其成分成交明細，配合櫃買中心逐筆明細與當日分類總計核對後，台積電收盤為 39,065,491 股，環球晶為 5,182,815 股。在兩張圖重新執行同一份巢狀請求原稿，300 根日 K 的 8,400 個主圖與跨股讀值全數相符。[首次快照](../testdata/pine-site-taiwan-nested-ticker-20261127-close.json) · [交易所原始報表](../testdata/pine-official-taiwan-block-day-20261127.json.gz) · [逐棒結果](../reports/pine-taiwan-exchange-volume.json)

同一期間以台積電日 K 請求 2330、2317、2059、6488、5274、5347、6223、6664，八檔的起訖時間、開高低收與成交股數共 16,800 個讀值均與 TradingView 匯出相符。信驊 2026 年 7 月 7 日每千股無償配發 99.99998677 股。本站按櫃買中心公告調整此前 202 根日 K，修正原有 1,010 個差異。另以 2022 年 6 月起的本站日 K 提供前期資料，重播信驊的 `request.splits()` 原稿，分子、分母、最近一次事件與時間的 1,500 個讀值一致，含 598 個缺值。在台積電日 K 上使用預設 lookahead 及 gaps_on，7 月 8 日讀到 11 比 10 的事件。從個股頁貼上原稿，也核對了最後一棒的 84 個行情與代碼讀值和 5 個拆股讀值。[原稿、四份 TradingView 匯出與本站快照](../testdata/pine-tv-taiwan-exchange-volume-20261127.json) · [櫃買中心除權息計算結果表](https://www.tpex.org.tw/zh-tw/announce/market/ex/cal.html)

Pine v6 在台積電日線宣告 `indicator(timeframe="1W")` 時，指標在週 K 上執行。在這個指標內用 `request.security("TWSE:2330", "1D", …)` 讀取日 K，`timeframe.period` 變為 `1D`，`timeframe.main_period` 保持 `1W`。2026 年 11 月 18 日是週三，連續回填的原稿顯示上一個週五的收盤價 2,350 元，開啟 `timeframe_gaps` 的原稿則顯示缺值。11 月 20 日收週線後，兩份原稿均顯示當日收盤價 2,000 元。本站用 305 根日 K 和 65 根週 K 重播，其中 6 根日 K 提供前期資料。2025 年 9 月 2 日至 2026 年 11 月 26 日的 299 根日 K 共 4,784 個欄位全數相符，包含 1,888 個缺值。最後一根週 K 使用 11 月 26 日兩端均有留存的未收棒快照，當時收盤價為 2,145 元，累計成交 208,887,109 股。11 月 27 日超出本站快照範圍。[兩份原稿與原生 CSV](../testdata/pine-tv-taiwan-declared-main-period-20261127.json) · [逐棒結果](../reports/pine-taiwan-declared-main-period.json)

同一個名稱在 Pine v1 至 v5 均未宣告。本站原先在 v5 會執行這份腳本，v1 至 v4 顯示的錯誤位置或訊息與 TradingView 不同。現在五份原稿均在編譯時回報與原生編輯器相同的行、欄及訊息。[五版原稿與原生診斷](../testdata/pine-tv-taiwan-declared-main-period-20261127.json) · [修正前結果](../testdata/pine-site-taiwan-declared-main-period-20261127-before.json)

已從個股頁貼上這七份原稿，核對 11 月 18 日與 20 日的 32 個圖例讀值，以及編輯器顯示的五個舊版診斷。[個股頁測試](tests/browser/pine-workspace.cjs)

在 TradingView 的台積電日線執行 Pine v1 至 v4 與省略版本宣告的五份原稿，核對 `change(time(...))` 取得的週、月、季、年起點差，以及 `security()` 在週 K 內計算的換月時間差。2025 年 12 月 2 日仍在同一週，原生週差為 0 秒，原先本站多算了 86,400 秒。修正後，295 根已收日 K 與 64 根已收週 K 的輸入一致，五份原稿的 11,800 個日線欄位全部相符，包含 1,863 個缺值。省略版本的匯出與明寫 v1 相同。[五份原稿與原生 CSV](../testdata/pine-tv-taiwan-legacy-calendar-deltas-20261127.json) · [修正前](../testdata/pine-site-taiwan-legacy-calendar-deltas-20261127-before.json) · [逐棒比對](../reports/pine-taiwan-legacy-calendar-deltas.json)

以 2026 年 10 月 1 日為例，日線的換季時間差是 7,948,800 秒。在同一根日 K 上，省略版本、v1、v2 的週線請求回傳 9 月 29 日的開棒時間，v3、v4 仍回傳 9 月 21 日的開棒時間。這組重播截至 11 月 20 日，11 月 23 至 26 日所在週在本站快照中尚未收棒，11 月 27 日超出快照日期。[原稿與資料範圍](../testdata/pine-tv-taiwan-legacy-calendar-deltas-20261127.json)

從台積電個股頁貼上這五份原稿，把分析日分別設為 2025 年 11 月 28 日與 2026 年 1 月 2 日。兩天共 80 個圖例讀值與原生匯出相符，涵蓋尚無前值時的缺值，以及跨年後第一根日 K 的月、季、年時間差。[個股頁驗證](tests/browser/pine-workspace.cjs)

台積電的 Pine v5、v6 日線腳本已核對 `timeframe.change()` 在週、月、季、年的首根交易棒，以及 `request.security()` 在週 K 計算換月、換季後，依 `barmerge.lookahead_off` 回填日 K 的日期。2026 年 1 月 2 日兩版的日線跨年訊號均為 1。兩組原稿分別以 88、300 根日 K 起算，請求 24、72 根週 K。本站截至 11 月 26 日可核對 87、299 根已收日 K，四次重播共 6,948 個值相符。11 月 27 日超出本站快照日期，其原生輸出另存於報告。[四份原稿與原生匯出](../testdata/pine-tv-taiwan-calendar-transitions-20261127.json) · [逐棒結果及所有切換日期](../reports/pine-taiwan-calendar-transitions.json)

從本站個股頁原樣貼上這四份腳本，把分析日分別設為 2026 年 1 月 2 日及 11 月 26 日，36 個圖例讀值均與各自日期的 TradingView 匯出相符。[個股頁驗證](tests/browser/pine-workspace.cjs)

在台積電的一般日 K 與平均日 K（Heikin Ashi）執行 v5、v6 原稿，`chart.is_*` 都回報主圖類型。在一般主圖用 `request.security()` 請求平均 K 線時，收盤價取自平均 K 線，`chart.is_heikinashi` 仍為假。換成平均 K 線主圖後，即使請求一般收盤價，該旗標仍為真。兩版另以直接運算式核對平均 K 線、新價線、磚形、卡吉及點數商品請求。本站在 299 根相同日 K 與 134 根相同的 30 分鐘 K 上核對 20,744 個值，修正了 4,918 個差異。v1 至 v4 各自對 `chart.is_standard` 回報的編譯位置與訊息也相符。[原稿及 11 份 TradingView 匯出](../testdata/pine-tv-taiwan-chart-types-20261127.json) · [修正前](../testdata/pine-site-taiwan-chart-types-20261127-before.json) · [逐棒核對與排除的棒位](../reports/pine-taiwan-chart-types.json)

在本站台積電個股頁將分析日設為 2026 年 11 月 26 日，原樣貼上四份 v5、v6 日 K 腳本。當天圖例中的 40 個讀值均與 TradingView 匯出相符，包含主圖類型與請求的收盤價。[個股頁測試](tests/browser/pine-workspace.cjs)

30 分鐘匯出另有 129 根在本站快照找不到對應 K 棒，28 根的成交量或價格有差異，9 根晚於分析日。逐棒報告列出各個不一致的欄位與兩端數值。磚形、卡吉、新價線及點數主圖已保存原生值，仍待核對本站能否重建相同的主圖 K 棒。另切換至 100R 區間圖時，版面未顯示腳本數列，保留待驗證。

在 TradingView 的台積電日 K 執行 Pine v5、v6 原稿，用 69 種正整數秒數核對 `timeframe.from_seconds()` 產生的週期字串、`timeframe.in_seconds()` 換算回的秒數，以及切換至週 K 計算時的結果。2026 年 7 月 22 日至 11 月 26 日有 87 根已收日 K 和 19 根對應週 K 可核對輸入。兩版各 609 個本站逐棒欄位全部相符，包括週線請求起初的 37 根缺值。11 月 27 日的原生輸出另存，超出這份本站快照的截止日。[原稿與兩次原生匯出](../testdata/pine-tv-taiwan-timeframe-seconds-20261127.json) · [逐棒結果](../reports/pine-taiwan-timeframe-seconds.json)

兩版台積電日線原稿都將 0、−1 及 −2,147,483,647 秒換成 `1S`，把整數缺值換成兩個字元的 `0D`。省略 `from_seconds()` 的必要參數會在編譯時指出引數位置。反向換算時，`in_seconds()` 省略週期、傳空字串或字串缺值都取得日 K 的 86,400 秒。`1T` 的秒數為缺值。`2S`、`1441`、`13M`、`53W`、`366D` 可寫入秒數換算，`1H` 在首次使用的 K 棒報錯。本次另在 v6 核對 `0D` 與小寫 `d` 的錯誤棒位。11 月 12 日至 26 日的六份原稿共 396 個本站逐棒欄位相符，六則執行診斷與兩則編譯診斷相符。其他倍數的界線、字串格式和呼叫情境仍待驗證。[原稿、原生匯出和診斷](../testdata/pine-tv-taiwan-timeframe-arguments-20261127.json) · [修正前結果](../testdata/pine-site-taiwan-timeframe-arguments-20261127-before.json) · [本站重播](../reports/pine-taiwan-timeframe-arguments.json)

在台積電個股頁把分析日設為 11 月 26 日，載入 11 月 12 日開始的相同台股行情，貼上六份週期引數原稿。圖表在截止日顯示的 36 個讀值全部符合 TradingView 匯出，包括 tick 秒數的 `∅`。[個股頁驗收](tests/browser/pine-workspace.cjs)

從台積電個股頁原樣套用三份函式庫指標，以 2026 年 8 月 25 日至 11 月 20 日的 59 根相同日 K 暖機。v6 經 `ta/14` 間接匯入 `RelativeValue/3`，八個圖例讀值相符。v5、v6 直接匯入第 3 版，各九個圖例讀值也相符。兩版原稿在相同位置各有兩個 `na`，圖例保留其 `∅` 符號與原先順序。[函式庫原稿與原生讀值](../testdata/pine-tv-taiwan-relative-v3-20261127.json) · [個股頁對照](../reports/pine-taiwan-library-legend.json)

TradingView 的台積電圖例會略過 `display.none`，顯示的 `plot` 遇到缺值則保留一格。價格為零且精度為 1 至 9 時會保留指定的小數位，精度為 0 或 10 至 16 時顯示 `0`。百分比另外保留百分號，例如精度 2 顯示 `0.00%`。在本站截到 11 月 26 日的相同日 K，三份原稿共 35 欄圖例通過核對。[原生圖例文字、原稿與三份匯出](../testdata/pine-tv-taiwan-legend-na-20261127.json) · [個股頁逐欄結果](../reports/pine-taiwan-library-legend.json)

個股頁的開發、預覽與正式建置均接受宣告 `//@version=6` 的圖表腳本。貼上 v1 至 v5 或省略版本的原稿時，編輯器會提示該稿的版本並保留原文。歷史版本的原生匯出可在獨立測試環境重播。[TradingView 版本規格](https://www.tradingview.com/pine-script-docs/language/script-structure/#version)

在 TradingView 的台積電日 K 執行六版繪圖原稿後，逐一讀取 56 個圖層的樣式選項。以本站相同的 299 根已收日 K 重播，16,744 個價格與缺值全部相符，其中含 3,584 個刻意在週三留下的缺值。本站已修正 16 處樣式對應，以及 v2、v4 兩份無法編譯原稿的首則診斷與位置。11 月 27 日六次盤中匯出的資料分別保存。在本站個股頁套用六份原稿，11 月 26 日的 56 個圖例讀值均與原生匯出一致。[原稿及 TradingView 樣式選項](../testdata/pine-tv-taiwan-plot-styles-20261127.json) · [逐棒結果](../reports/pine-taiwan-plot-styles.json)

在同一個 TradingView 版面的第二張台積電日 K 圖，另執行六版依開收盤價變化的繪圖原稿，以及一份依星期變化的 v6 原稿。七次匯出分別保存，299 根相同已收日 K 的 8,372 個讀值全部相符，含 1,792 個缺值。11 月 27 日超出本站對照的截止日，該棒的每次原生讀值另存。從本站個股頁原樣套用七份原稿，11 月 26 日的 28 個圖例讀值均符合各自的原生匯出。[七份原稿、圖表設定、原生行情與 PNG](../testdata/pine-tv-taiwan-candle-paths-20261127.json) · [逐棒與圖像對照](../reports/pine-taiwan-candle-paths.json)

階梯線的轉折位於相鄰兩根 K 棒中心的中點。連續階梯線跨過週三缺值，斷開樣式則在缺值兩側各留半根寬的水平線。菱形標記出現在數值改變及缺值後恢復的位置。修正後，在八張原生指標窗 PNG 的校準範圍內，1,808 個線段取樣、452 個標記位置檢查及 558 個菱形中心、外圈與背景取樣相符。線段位置容許 1.5 個原圖像素的刻度與取樣誤差，逐棒數值要求完全相等。這批 v1 至 v3 折線與階梯線省略透明度時，原生筆畫約為 65% 不透明。個股頁截圖已驗證這些筆畫與新版菱形的內外層顏色。完整抗鋸齒輪廓、其他線寬、面積填色及首末棒邊界仍待逐項驗證。[修正前的線段與標記位置](../testdata/pine-site-taiwan-candle-paths-20261127-before.json.gz) · [各圖層取樣結果](../reports/pine-taiwan-candle-paths.json)

台積電日 K 的六版 TRIX 原稿先對收盤價取自然對數，再連算三次指數移動平均。5 日、15 日兩條 TRIX、9 日訊號線、柱狀圖及交叉訊號均可由原稿計算。直接呼叫未宣告的 `trix()`（v1 至 v4）或 `ta.trix()`（v5、v6）時，本站也會顯示同版 TradingView 的編譯診斷。[六版原稿、原生匯出及診斷](../testdata/pine-tv-taiwan-trix-20261127.json)

重播以 2025 年 9 月 1 日為指標的計算起點，逐棒比較 9 月 2 日至 2026 年 11 月 26 日的 299 根已收台積電日 K。修正 EMA 初始值、遞迴精度與對數運算後，六版指標的 10,764 個欄位及三份分解算式的 9,568 個欄位全部相符，包含 1,587 個原生缺值。在本站個股頁套用六版原稿，11 月 26 日的 36 個圖例讀值均符合原生匯出在腳本指定精度下的數值。各次匯出的 11 月 27 日盤中快照另存，尚待相同時點的本站資料核對。[逐棒結果](../reports/pine-taiwan-trix.json) · [修正前的差異](../testdata/pine-site-taiwan-trix-20261127-before.json.gz)

台股腳本可用 `request.security("TPEX:6488", "1D", syminfo.industry)` 讀到環球晶的 `Industrial Machinery`，台積電的同一欄位則為 `Semiconductors`。商品名稱與分類按證券身分及分析截止日取得。台積電、環球晶、0050、00791B 和 00981A 的首次觀測為 2026 年 11 月 24 日，鴻海、富邦金及中華電為 11 月 27 日。資料庫已有 ISIN 時按 ISIN 核對。舊資料列缺少 ISIN 時，需同時對上交易所、代碼、商品類別、掛牌日及中文名稱。[商品對應與原始輸出](../testdata/pine-tv-taiwan-issuer-profiles-20261127.json)

11 月 27 日在 TradingView 的台積電日 K 原樣執行兩份 v6 腳本，以 11 月 24 至 26 日的三個已收盤交易日核對八檔台股。本站重播的 168 個開收盤時間與量價欄位、144 個商品欄位均相符。另重跑 11 月 24 日保留的腳本，先前 v4 至 v6 案例中的 1,758 處名稱與分類差異已消除。在台積電個股頁貼上 v4 原稿，台積電、0050 與環球晶的三個名稱判斷均顯示與原生圖表一致的 1。其他商品及首次觀測以前的名稱、分類仍待核對。[本站唯讀快照](../testdata/pine-site-taiwan-issuer-profiles-20261127.json) · [v6 逐棒報告](../reports/pine-taiwan-issuer-profiles.json) · [舊版修正前的差異](../testdata/pine-site-taiwan-issuer-profiles-20261127-before.json) · [舊版重播](../reports/pine-taiwan-symbols.json)

在台積電日 K 貼上 `request.security("TWSE:2330", "1W", ta.sma(close, 20))`，v6 在 2026 年 11 月 26 日讀到最近一根已收週 K 的收盤價 2,000 元，20 週均價為 2,377 元。六版各以原生語法檢查簡單、線性加權及成交量加權週均線。後兩條線依原稿四捨五入至小數點後兩位。另把均線資料起點設為 2025 年 9 月 1 日，v1、v2 在 2026 年 1 月 12 日首次顯示均線，v3 至 v6 在 1 月 16 日首次顯示。使用相同量價和交易時段重播，一般圖表和 K 線回放共 25,046 個逐棒欄位相符，其中 1,094 個為原生缺值。在個股頁把分析日切到 2026 年 11 月 20 日收週，再貼上六份原稿，圖上 42 個欄位也全部相符。[六份指標原稿、週線行情與兩次匯出](../testdata/pine-tv-taiwan-twenty-week-20261127.json) · [逐棒結果](../reports/pine-taiwan-twenty-week.json)

v1、v2 的 11 月 23 至 26 日保留待驗。TradingView 回放的最後一根日 K 已停在 26 日，收盤 2,145 元，但兩版指標的週線請求都讀到 2,170 元。本站同日的週線快照收在 2,145 元、成交量 208,887,109 股。另一次直接匯出回放所請求的週線，當時的讀值已變為 2,165 元、228,040,245 股。每次匯出均保留原檔和圖表模式。[各次原生快照](../testdata/pine-tv-taiwan-twenty-week-20261127.json)

台積電日 K 的 v4、v5、v6 原稿各自把 `format.inherit`、`format.price`、`format.percent`、`format.volume`、`format.mintick` 接到繪圖標題。TradingView 三版均顯示常數名稱的最後一段，例如 `format.volume` 的字串值是 `volume`。本站已修正 v4 多印的 `format.`。以 2025 年 9 月 2 日至 2026 年 11 月 26 日的 299 根相同行情重播，三版的標題及 5,382 個逐棒讀值均相符。三份匯出各自保留 11 月 27 日的盤中棒。這組對照驗證標題中的字串值，數值轉為文字的格式由獨立案例驗收。[原稿與原生匯出](../testdata/pine-tv-taiwan-format-constants-20261127.json) · [逐棒結果](../reports/pine-taiwan-format-constants.json) · [修正前結果](../testdata/pine-site-taiwan-format-constants-20261127-before.json.gz)

在個股頁貼上使用 `format.volume` 的 v4、v5 或 v6 指標，台積電 2026 年 11 月 26 日的 44,449,745 股在圖例顯示為 `44.45 M`。九份原稿在 300 根已收日 K 上共有 21,600 個繪圖數值與 TradingView 相符。另在個股頁核對 68 個原生圖例讀數，涵蓋負數、接近零、K/M/B/T 單位進位，以及預設和逐線精度。例如 `3.14159265` 省略精度時顯示為 `3`。00981A 的 v4 原稿也在 293 根相同行情上對到 1,758 個繪圖數值，另六日的成交股數有差異。各次匯出均保留 11 月 27 日的盤中棒。[原始碼與原生匯出](../testdata/pine-tv-taiwan-volume-format-20261127.json) · [逐棒結果與六日輸入差異](../reports/pine-taiwan-volume-format.json) · [個股頁圖例](../reports/pine-taiwan-volume-format-legend.json)

以同一天的成交股數呼叫 `tostring(volume, format.volume)`（v4）及 `str.tostring(volume, format.volume)`（v5、v6），三版均傳回 `44.45M`，數字和單位相連。以當天開收盤價計算的漲跌幅則轉為 `-0.23%`。11 月 16 日至 26 日的九個交易日，每版五種格式共 135 個字串均與 TradingView 逐字相符。原稿將字元位置和長度寫入圖表欄位，重播可還原每個字串及缺值的位置。[三版原稿、字串與原生匯出](../testdata/pine-tv-taiwan-quote-strings-20261127.json) · [本站逐棒結果](../reports/pine-taiwan-quote-strings.json)

台積電 300 根已收日 K 上，Pine v1 至 v6 的策略方向、委託群組與手續費共九個常數，已核對其字串值及四種相等比較。舊版會區分引號，例如 `strategy.direction.long == "long"` 在 v1 至 v3 為假，用單引號寫成 `'long'` 則為真。v4 至 v6 的兩種寫法都為真。六版原生編譯器都接受 `strategy.direction.all`。[原始碼與原生匯出](../testdata/pine-tv-taiwan-strategy-constants-20261127.json) · [逐棒結果](../reports/pine-taiwan-strategy-constants.json)

在同一委託群組中以字串指定 `"ONE_CANCEL_OTHERS"`、`"REDUCE_SIZE"` 或 `"NONE"`，可與對應的 `strategy.oca.*` 常數混用。11 月 16 日的台積電限價單中，取消組第二筆未成交，減量組第二筆從 5 股降為 3 股，無連動的兩筆都按原數量成交。六版原稿各有五筆交易於 11 月 18 日平倉，合計損益每版均為 −825 元。逐棒部位、損益、進出場日期、成交價及股數已對上 TradingView。匯出中的 11 月 27 日盤中棒另存，歷史重播截止於 11 月 26 日收盤。[六版原稿、圖表與成交明細](../testdata/pine-tv-taiwan-mixed-oca-20261127.json) · [逐棒與逐筆核對結果](../reports/pine-taiwan-mixed-oca.json)

台積電 2025 年 9 月 1 日至 2026 年 11 月 26 日的 300 根日 K 上，六版原稿分別計算帶正負號的價差、絕對值、取整、極值、平均及多空條件。每版核對 4,500 個輸出，涵蓋正負半整數、平盤及缺值，均與 TradingView 一致。TradingView 的 v1 至 v3 編譯器會拒絕 `min(u,s,v)`。本站在讀取行情前回報相同的第一則診斷，列出傳入的型別與可用的雙參數寫法。v4 至 v6 可直接執行多參數寫法。11 月 27 日的原生匯出各自保留盤中棒，逐棒比對截至 11 月 26 日收盤。[六版原稿與原生匯出](../testdata/pine-tv-taiwan-price-math-20261127.json) · [逐棒結果與診斷](../reports/pine-taiwan-price-math.json)

台積電日 K 上的 v3、v4 原稿以四種 `gaps` 與 `lookahead` 設定請求 00981A 的週線時間及前週收盤價。切換顯示設定前後，本站在 244 根行情相同的日 K 上比對了 14,640 個跨股讀值，全部相符。另有 52 根的回看期間含不同的 ETF 成交量，4 根所在週截至分析日仍在形成。十份原生匯出各自保留 11 月 27 日盤中那根 K 棒。[原稿及原生匯出](../testdata/pine-tv-taiwan-weekly-merge-inputs-20261127.json) · [逐棒結果](../reports/pine-taiwan-weekly-merge-inputs.json)

在 TradingView 直接執行 `barmerge.gaps_off ? 1 : 0`，v3 得到 1，v4 得到 0。兩版把同一常數傳給 `input()` 時，預設值都是 `false`。在台積電 2025 年 9 月 1 日至 2026 年 11 月 26 日的 300 根日 K 上，本站的 10,200 個常數比較腳本讀值與原生匯出相符。另在兩個版本的設定中反轉四個核取方塊，確認預設與變更後共 10,800 個讀值均相符。另有八份無效的 `plot()` 或 `security()` 原稿，在讀取行情前產生對應的原生診斷。[輸入原稿與原生匯出](../testdata/pine-tv-taiwan-weekly-merge-inputs-20261127-defaults.json) · [逐棒與診斷結果](../reports/pine-taiwan-weekly-merge-inputs.json)

在台積電 2025 年 9 月 1 日至 2026 年 11 月 26 日的 300 根日 K 上，Pine v3 至 v6 原稿把交易時段、價格調整及各版可用的公司事件常數接在繪圖標題中。本站修正 v3、v4 的三個價格調整字串後，四版的所有標題與本站行情上的 13,200 個逐棒值均與原生輸出一致。這組比對涵蓋常數本身。股利、盈餘、拆股請求的金額與入帳日期由各自的資料報告驗收。[四版原稿與匯出](../testdata/pine-tv-taiwan-field-selectors-20261127.json) · [逐棒結果](../reports/pine-taiwan-field-selectors.json) · [修正前結果](../testdata/pine-site-taiwan-field-selectors-20261127-before.json.gz)

台積電日 K 請求 00981A 週 K 的六版原稿，分別繪出在 ETF 週線內計算的四週均線，以及前週收盤價合併到主圖後的四日均線。2026 年 11 月 19 日，同樣省略 `lookahead` 時，v1、v2 讀到的前週收盤價為 24.70，v3 至 v6 讀到 21.46。每版均從 TradingView 匯出 300 根日 K，另匯出 ETF 的 78 根週 K。使用本站行情時，每版有 229 根日 K 的主圖、ETF 和回看期間輸入完全相同，六版合計 9,618 個逐棒讀值完全一致。另有 67 根的回看期間含兩邊成交量不同的已收週 K，4 根落在形成中的週 K，保留待核對。[六版原稿與原生匯出](../testdata/pine-tv-taiwan-weekly-benchmark-20261127.json) · [逐棒結果與排除日期](../reports/pine-taiwan-weekly-benchmark.json)

用證交所的單一證券與股票組合鉅額明細核算後，本站價格 API 可提供 00981A 在 2026 年 11 月 26 日的成交量 619,194,428 股。當週截至該日累計 4,470,000,077 股，與 TradingView 週 K 快照相同。用這份本站回應重播上述週均線，原先排除的 11 月 23 至 26 日四根日 K 也可核對，每版可驗收的日 K 從 229 根增至 233 根。此結果涵蓋指定截止日的快照，盤中逐筆變化另行驗收。[本站價格 API 回應](../testdata/pine-site-taiwan-etf-volume-20261127-api.json) · [證交所當月行情](https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY?date=20261101&stockNo=00981A&response=json)

另六份 v1 至 v6 原稿在台積電日 K 請求 00981A 的日量、週量與前週量。使用 TradingView 自身行情重播時，300 根日 K 的 16,800 個讀值全部相符。使用本站行情時，每版有 257 根日 K 的來源資料完全一致，合計 14,392 個讀值相符。其餘日期出現的 404 個讀值差異皆可追溯至六天的原始成交股數。例如 5 月 8 日本站與證交所均為 535,264,194 股，TradingView 為 535,264,190 股。報告保留每處差異的主圖日期、來源棒時間和兩邊股數。[原稿與匯出](../testdata/pine-tv-taiwan-etf-volume-20261127.json) · [逐棒報告](../reports/pine-taiwan-etf-volume.json) · [證交所五月行情](https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY?date=20260501&stockNo=00981A&response=json)

六版台積電 KD 原稿使用九期隨機指標，再取兩次三期簡單移動平均。2026 年 8 月 10 日，TradingView 匯出的 K 與 D 同為 78.2312925170068，當天的向下交叉訊號為 0。本站 v5、v6 原先把隨機指標四捨五入到小數第十位，導致當天多出一次向下交叉。保留完整精度後，六版的 300 根日 K 各有 40 次向上交叉和 40 次向下交叉。兩組相同行情各有 12,600 個逐棒值相符。暖機用的前 12 根日 K 另有原生行情、成交量及收棒時間可核對。這組原稿在 11 月 24 日遇到單日零振幅時，一期 RSV 沿用前值 75。[原稿與原生匯出](../testdata/pine-tv-taiwan-stochastic-20261127.json) · [逐棒結果](../reports/pine-taiwan-stochastic.json) · [修正前結果](../testdata/pine-site-taiwan-stochastic-20261127-before.json.gz)

在 TradingView 的參數視窗把 `Period` 從 9 改成 3，v1 和 v6 的台積電 KD 原稿各有 2,100 個逐棒值與本站重算相符，向上與向下交叉各為 44 次。2026 年 11 月 26 日的 K 顯示為 `76.2515262515`，D 顯示為 `62.7812002812`。另一份 v6 原稿讓兩條線共用 `close / 3`，分別顯示 `715.0000000000` 與 `715.00`。三份原稿在本站個股頁共顯示 21 個圖例字串，均與 TradingView 當日圖例一致。[三期 KD 與精度案例](../testdata/pine-tv-taiwan-stochastic-20261127-inputs.json)

台積電 300 根日 K 已逐版核對 Pine v4 至 v6 的線型、延伸方向、座標、文字對齊和標籤樣式常數。六份原稿直接把常數寫進圖名，例如 `line.style_dashed` 在三版均顯示為 `dsh`。另三份原稿用 `"bt"` 將線段及標籤改為時間座標，用 `"dot"` 改為點線，並用 `"luprg"` 指定標籤樣式。九份原稿在 TradingView 匯出行情與本站相同行情上，各有 49,200 個逐棒讀值相符。常數的字串值涵蓋 122 個版本項目。圖層模型另有座標、線型及標籤樣式檢查，完整繪圖外觀仍待比對。[原稿與十次匯出](../testdata/pine-tv-taiwan-drawing-constants-20261127.json) · [逐棒報告](../reports/pine-taiwan-drawing-constants.json) · [修正前結果](../testdata/pine-site-taiwan-drawing-constants-20261127-before.json.gz)

台積電 2025 年 9 月 1 日至 2026 年 11 月 26 日的 300 根日 K 上，六版 Pine 的 12 個 `shape.*` 與 5 個 `location.*` 常數均已核對。原稿直接用常數作為圖名，並以相同常數指定圖形和位置。14 份原稿以本站相同的行情重播，69,600 個逐棒讀值相符，含 1,944 個缺值。29,400 次標記檢查涵蓋出現與否、時間、樣式、定位方式及指定的價格座標。這批證據涵蓋歷史日 K；`plotshape()` 的盤中更新、所有參數組合及完整外觀仍待核對。[原生匯出及原稿](../testdata/pine-tv-taiwan-signal-markers-20261127.json) · [逐棒報告](../reports/pine-taiwan-signal-markers.json)

`plotshape(close > open, location=location.absolute)` 在 v5、v6 的原生副圖上，收紅時圓點位於 1，其餘位於 0。本站已修正這兩個價格座標，也會保留相對位置訊號的逐棒原始數值。原生圖像保留完整副圖及價格軸，索引記錄下載原圖的雜湊與裁去帳號橫幅的範圍。[v5 原生圖像](../testdata/pine-tv-taiwan-signal-markers-20261127-absolute-v5.png) · [v6 原生圖像](../testdata/pine-tv-taiwan-signal-markers-20261127-absolute-v6.png) · [修正前對照](../testdata/pine-site-taiwan-signal-markers-20261127-before.json.gz)

台積電日 K 的 `shape.arrowup` 和 `shape.arrowdown` 會隨 K 棒間距改變寬度，指定的固定尺寸控制箭頭高度。四份 v4、v6 原稿在兩套相同行情上各有 12,000 個讀值相符。49 個原生箭頭樣本的 1,862 列輪廓寬度全部相符，包含先前首尾各差一像素的最小向上箭頭。[原稿與圖像](../testdata/pine-tv-taiwan-marker-glyphs-20261127.json) · [輪廓報告](../reports/pine-taiwan-marker-glyphs.json)

另一組六版台股指標使用 `size.auto` 至 `size.huge` 當作繪圖標題，從原生 CSV 可直接讀出六個字串值。加上一份每棒各畫一個向上與向下箭頭的 v6 原稿，在相同的 300 根台積電日 K 上，本站與 TradingView 的 13,800 個逐棒讀值相符。四張原生 PNG 涵蓋 124 個最小尺寸箭頭。以同一根 K 棒上的一對箭頭共用水平中心，檢查著色範圍與邊緣四分之一像素覆蓋量，47,376 個像素均相符。取樣之間的縮放使用插值，其他顯示倍率、顏色與重疊背景仍待核對。[七份原稿與原生匯出](../testdata/pine-tv-taiwan-stock-sizes-20261127.json) · [逐棒與像素報告](../reports/pine-taiwan-stock-sizes.json) · [修正前結果](../testdata/pine-site-taiwan-stock-sizes-20261127-before.json.gz)

台積電在 2026 年 11 月 24 日的開、高、低、收都是 2,230 元，成交 11,501,344 股。TradingView 的日內強弱指標（`iii`）和 Williams 變動累積派發指標（`wvad`）在這根日 K 都回傳 `na`。v4 原稿與使用 `ta.` 名稱的 v5、v6 原稿各核對了 300 根日 K 和 279 根相同行情的一分鐘 K。本站以完整的匯出精度重播，3,474 個指標值及 1,737 個成交量值皆相符。v1 至 v3 的六份單欄原稿也核對了未宣告識別字的訊息及行列位置。[原始碼與匯出](../testdata/pine-tv-taiwan-volume-pressure-20261127.json) · [逐棒結果](../reports/pine-taiwan-volume-pressure.json)

一分鐘圖匯出涵蓋 11 月 25 日 12:43 至 26 日 13:24。其中 21 根與本站同時間的輸入有差異，另有 7 根僅出現在本站。同區間的本站行情全數送入引擎，報告逐筆保留排除時間及原因。直接重播 TradingView 匯出的日線與分鐘行情時，5,400 個輸出值全部相符。[行情差異與重播報告](../reports/pine-taiwan-volume-pressure.json)

台積電 300 根日 K 的六版重心指標（COG），以及 v4 至 v6 的錢德動量震盪指標（CMO），已用期間 1、5、缺值來源及全零來源逐棒核對。v5、v6 先前各有 971 個圖表值在小數第 10 位取整時失去原生精度。省略版本的重心原稿兩次原生匯出逐位元組相同，也與明確宣告 v1 的匯出相同。將七份原稿分別用 TradingView 匯出行情和相同的本站行情重播，每組核對 18,300 個值，包括缺值，均與原生 CSV 完全相等。v1 至 v3 呼叫內建 `cmo` 時均已核對找不到函式的錯誤文字，v2、v3 的單欄原稿指向第 3 行第 1 欄，省略版本時原生錯誤指向第 1 行第 1 欄。這組樣本涵蓋 2025 年 9 月 1 日到 2026 年 11 月 26 日的歷史日線。[原稿與 TradingView 匯出](../testdata/pine-tv-taiwan-window-momentum-20261127.json) · [逐棒報告](../reports/pine-taiwan-window-momentum.json)

台積電日 K 透過 v4、v6 的跨股請求讀取 00662 日 K 與週 K 時，COG 的分子必須從最新一棒往前累加。在 297 根輸入相同的台積電日 K 上，兩版的日線值、週線收棒值，以及開啟 `gaps_on` 與 `lookahead_on` 的週線值，共 1,782 個輸出含缺值均與原生匯出精確相等。原案例另有三根輸入不一致的台積電日 K，報告保留其時間。[修正前的逐欄誤差](../testdata/pine-site-taiwan-window-momentum-20261127-weighted-before.json.gz) · [跨股與跨週期重播](../reports/pine-taiwan-weighted-indicators.json)

台積電日 K 上的六版策略均可讀取最大多單、最大空單、最大總持倉及目前進場名稱。這組原稿加碼到多單 7 股、反向開倉並加碼到空單 11 股，再部分平倉。多筆進場時，名稱取自仍持有的第一筆，空倉時為空字串。v4 至 v6 可用 `strategy.position_entry_name[1]` 讀取前一棒的名稱。v1 至 v3 對名稱使用歷史索引時回報編譯錯誤。六份單一錯誤原稿保留完整診斷，三份多錯誤原稿只核對畫面可見的第一筆。修正前，本站 v1 至 v4 會拒絕這組策略原稿，v5、v6 的進場名稱歷史值共有 20 處差異。修正後，以 TradingView 匯出行情及本站相同的 300 根日 K 分別重播，各比對 61,200 個圖表值及 876 個交易明細欄位，均相符。盤中成交仍待驗證。[原稿與 TradingView 匯出](../testdata/pine-tv-taiwan-strategy-positions-20261127.json) · [逐棒報告](../reports/pine-taiwan-strategy-positions.json)

台積電的預設下單數量已用三種原稿逐版重播。六版設定固定 7.75 股時都成交 7 股。固定金額 25,000 元的市價空單，11 月 23 日收盤價為 2,030 元，次日以 2,230 元成交 12 股。18 組原稿各自重播 300 根日 K，涵蓋固定股數、固定金額、權益百分比、反向開倉及明確指定股數。兩套相同行情各核對 81,000 個圖表值及 1,044 個交易明細欄位。[策略原稿與原生匯出](../testdata/pine-tv-taiwan-strategy-sizing-20261127.json) · [逐棒與成交對照](../reports/pine-taiwan-strategy-sizing.json)

六版的 `strategy.cash` 與 `strategy.commission.cash_per_order` 用作圖名時均顯示 `cash_per_order`，TradingView 會保留兩條同名序列。兩個常數直接比較，在 v1 至 v3 得到假，在 v4 至 v6 得到真。另以 15 份原稿保留末根日 K 的原生圖例，涵蓋單雙引號、舊版別名及串接。v1 至 v4 呼叫 `strategy.default_entry_qty` 的錯誤訊息及位置已核對。v5、v6 的函式結果目前涵蓋三種下單模式，在每根 K 棒傳入開盤價、收盤價及固定價 2,500 元的樣本。[修正前對照](../testdata/pine-site-taiwan-strategy-sizing-20261127-before.json.gz) · [圖例值與舊版診斷](../reports/pine-taiwan-strategy-sizing.json)

六版策略已在台積電 300 根日 K 上逐棒比對持倉、已實現與未實現損益。六版原稿的初始資金均為新台幣 100 萬元，最後有三筆平倉，合計虧損 1,650 元，另有一筆空單未平倉、浮盈 85 元。另一組 v5、v6 原稿涵蓋有獲利及有虧損的交易。兩套相同行情分別核對 34,200 個圖表值及 344 個交易明細欄位。這批樣本涵蓋歷史日線和原稿指定的數量及條件。[原稿、圖表及交易匯出](../testdata/pine-tv-taiwan-strategy-account-20261127.json) · [逐棒報告](../reports/pine-taiwan-strategy-account.json)

在 v1 至 v4 使用 `strategy.avg_trade` 等十個後期績效欄位，TradingView 會回報未宣告。本站已逐行對齊 20 份原稿共 56 筆診斷，包括 v1 指向第 1 行、多欄腳本錯誤順序，以及 v4 引號。該十個欄位的 v5、v6 數值與空值另由日 K 策略原稿驗證。[修正前結果](../testdata/pine-site-taiwan-strategy-account-20261127-before.json.gz) · [修正後結果](../reports/pine-taiwan-strategy-account.json)

六版另各執行四份手續費原稿。台積電在 2026 年 10 月 28 日及 29 日均以 2,420 元開盤，無手續費時這筆同價進出被列為打平。每筆收費 15 元時則列為虧損 30 元。11 月 26 日仍持有一股空單，進場價 2,230 元、收盤價 2,145 元。圖表 `strategy.openprofit` 為 85 元，交易明細在免收費、每筆 15 元、每股 4 元、成交金額 1% 四種設定下分別為 85、55、77、41.25 元。本站交易明細依最後一棒收盤價估計出場費用，進場已付費用取自同次執行的成交紀錄。舊版的 `strategy.grossloss` 也已納入未平倉的進場費用。[原始腳本與原生匯出](../testdata/pine-tv-taiwan-strategy-fees-20261127.json) · [修正前結果](../testdata/pine-site-taiwan-strategy-fees-20261127-before.json.gz) · [逐棒與成交對照](../reports/pine-taiwan-strategy-fees.json)

真實波幅已在 TradingView 台積電日、週、月及六種分鐘 K，以及 00981A 日 K、月 K 上逐版執行。00981A 上市首月沒有前收價，六版的變數和傳入 `false` 的函式都回傳 `na`，傳入 `true` 則得到當月高低差約 0.19。v5、v6 的 32 棒計算起點也有相同差別。台積電日 K 與一分 K 另核對了上漲、下跌分支及前一棒的結果。v1、v2 接受位置參數 `tr(false)`，對 `tr(handle_na=false)` 回報編譯錯誤。v3、v4 可用該具名參數，v5、v6 以 `ta.tr` 呼叫。[原稿、圖表設定與原生輸出](../testdata/pine-tv-taiwan-true-range-20261126.json)

100 組歷史案例用 TradingView 匯出行情重播，核對了 153,000 個波幅及分支輸出。以本站相同起訖時間、開高低收及成交量重播，核對了 106,686 個波幅及分支輸出，另有 37,167 個前收、成交量與時間欄位。兩組皆無超出 `1e-12` 的差異，缺值位置完全一致。修正前兩組各有 16 個首棒或前棒值不同，且本站接受了兩份 TradingView 會拒絕的原稿。逐筆形成中的 K 棒仍待同輸入核對。報告保留無相同行情的數量、不同欄位與時間戳範例。[修正前結果](../testdata/pine-site-taiwan-true-range-20261126-before.json.gz) · [逐棒比對報告](../reports/pine-taiwan-true-range.json)

六個版本的 17 個具名顏色已在台積電日 K 與一小時 K 上逐一核對。舊稿的 `blue`（v1 至 v3）為 `#0000FF`，`color.blue` 在 v4 為 `#2196F3`，在 v5、v6 為 `#2962FF`。TradingView 圖例的每個色值都與同版原稿的色碼比較或 RGBA 通道輸出交叉核對。本站以相同開高低收、成交量及起訖時間的 442 根日 K 和 58 根一小時 K 重播，109,000 個數值與 51,000 個圖層色值皆相符。兩個週期各有 445 根原生匯出，缺少相同行情的 K 棒另列於報告。[原稿、圖例色碼及匯出](../testdata/pine-tv-taiwan-named-palette-20261126.json) · [逐棒比對](../reports/pine-taiwan-named-palette.json)

週期分支已在台積電日、週、月及六種分鐘 K 上逐版實測，腳本也在 00662 日 K、週 K 的請求內讀取週期欄位。v1 至 v3 可直接使用 `isdwm`、`isminutes`、`isseconds`。舊版 `interval` 與 v4 的 `timeframe.multiplier` 在單日、單週和單月均回傳 1。v6 在台積電日 K 上請求 00662 週 K 時，`timeframe.period` 為 `1W`，`timeframe.main_period` 保留 `1D`。v4 會對 `timeframe.isticks` 回報未宣告，v5、v6 可編譯該名稱。[六版原始碼、匯出與診斷](../testdata/pine-tv-taiwan-timeframe-flags-20261126.json)

修正前，78 組案例中有 28 組無法編譯合法舊稿，能執行的案例在本站相同行情中有 17,019 個輸出值不同。修正後，TradingView 行情重播的 756,787 個值與本站相同行情的 473,572 個值皆逐棒一致。台積電 11 月 18 至 20 日的 795 根一分鐘 K 中，有 649 根的開高低收、成交量與起訖時間完全相符。六版腳本在這 649 根主圖 K 上請求 00662 日 K、週 K 的結果均相符。另以 11 月 25、26 日的官方分鐘資料重播最近一分鐘樣本。兩段一分鐘樣本分別有 146 根、25 根行情不同，逐欄差異已記入報告。秒線與逐筆圖上的週期分支仍待原生對照。[修正前結果](../testdata/pine-site-taiwan-timeframe-flags-20261126-before.json.gz) · [修正後結果](../reports/pine-taiwan-timeframe-flags.json)

在台積電圖表上，六版 Pine 腳本都實測了當棒與前棒的開高低收、前兩棒成交量、量差、量比及「放量才顯示收盤價」，並在腳本內請求 00662 的日 K 與週 K。九種主圖週期共 54 組，使用 TradingView 行情重播的 1,254,240 個值及本站原快照中相同行情的 753,209 個值逐棒相符。另保存了兩份重複匯出，重疊時段的 159,310 個腳本值一致。[六版原稿與原生匯出](../testdata/pine-tv-taiwan-volume-history-20261126.json) · [逐欄比對及行情差異](../reports/pine-taiwan-volume-history.json)

同一分析日的新版本站資料補齊了 2026 年 11 月 24 日的成交量。台積電的 13,213,039 股扣除鉅額成交 1,711,695 股後為 11,501,344 股，00662 為 79,228,613 股。兩者都對上 TradingView，當日新增 205 個相符的腳本值。部分分鐘 K 的來源仍待核對。例如，11 月 17 日 10:34、10:35 的台積電成交量，TradingView 依序為 262,000、382,000 股，本站為 263,000、381,000 股。本站留存的分鐘檔可重現此差異，當天缺少逐筆成交紀錄。這兩根以及依賴它們的歷史值保留待驗。[台積電修訂快照](../testdata/pine-site-taiwan-volume-history-20261126-prices.json.gz) · [00662 修訂快照](../testdata/pine-site-taiwan-volume-history-20261126-peer.json)

台積電九種週期的歷史 K 棒已逐版核對七個星期常數。Pine v1 至 v3 使用 `monday` 等名稱，v4 至 v6 使用 `dayofweek.monday` 等名稱。樣本也涵蓋依星期篩選收盤價、日期函式及 v4 至 v6 的交易日與時區。週 K 和月 K 的 `time_tradingday` 取最後交易日，`time_tradingday[1]` 取前一根 K 棒的交易日。修正後，81 組重播在 TradingView 行情的 1,190,533 個值和本站相同行情的 613,075 個值均相符，包含缺值位置。這批結果涵蓋歷史圖表，形成中 K 棒的交易日更新仍待原生驗證。[原稿與原生匯出](../testdata/pine-tv-taiwan-weekdays-20261126.json) · [逐棒結果與排除原因](../reports/pine-taiwan-weekdays.json)

跨股交易日曆使用同六個版本的腳本，在台積電圖表請求 00662 日 K 和週 K 的當棒與前棒。九種主圖週期共 54 組有相同輸入，原生行情重播的 297,351 個值及本站相同行情的 196,332 個值逐棒相符。另保留六組最近一分鐘圖的重跑，匯出中 445 根 K 棒及腳本欄位與較長區間的匯出一致，日期超出本站資料截止日，未計入本站相符筆數。[跨股原稿與原生匯出](../testdata/pine-tv-taiwan-peer-calendar-20261126.json) · [跨股逐棒報告](../reports/pine-taiwan-peer-calendar.json)

在 web 目錄執行 `npm ci`、`npm run dev` 可使用驗證版。驗證部署用的靜態資產時，先執行 `npx tsc -b`，再執行 `node node_modules/vite/bin/vite.js build --mode pine-preview --outDir dist/pine-preview`。Docker Compose 可在建置時指定 `WEB_BUILD_MODE=pine-preview`。一般 production 建置保留未開放的入口。

`node scripts/pine-coverage.mjs` 預設輸出台股 v6 的逐項清單，驗證版亦可下載 `/pine-coverage.csv`。索引區分本機測試和 TradingView 原生對照。執行 `node node_modules/vite/bin/vite.js build --mode pine-release` 時，每個 v6 項目均須有相符的原生對照，並按實際建置核對引擎與圖表的證據。要查閱台股各版本的歷史紀錄，可使用 `--all-versions --taiwan-stocks`。

如需重播個股頁的成交量圖例，將 `PINE_WEB_DIST` 指向驗證版，`TEST_DATABASE_URL` 指向測試用 PostgreSQL，`PINE_VOLUME_LEGEND_RECEIPT` 設為輸出報告的絕對路徑，再從專案根目錄執行 `go test -count=1 -run '^TestPineWorkspaceBrowser$' ./internal/httpapi`。報告保存畫面上的讀數、原始腳本名稱，以及實際載入的引擎和圖表元件雜湊。

本機 815 份回歸腳本中，v5 的 `v5-error-messages-08.pine` 使用兩層迴圈。在其他腳本同時執行時，曾觸發 500 毫秒迴圈上限，也曾耗盡測試環境的 30 秒執行時間。改為在其他範例完成後依序執行兩份長迴圈原稿，815 份的結果均與先前版本一致。這些時間紀錄保留為本機觀測，TradingView 的同輸入逾時行為仍待核對。[各次執行紀錄](../reports/pine-corpus-loop-timing-20261127.json)

每次續作台股 v6 驗收時，使用已登入 TradingView 的瀏覽器（ChatGPT 內部瀏覽器或 Claude in Chrome）開啟「Pine 相容性驗證」版面，在 Pine Editor 原封不動執行 v6 原稿，保存 Pine Logs、圖表匯出或原生診斷。保留原始碼、商品、週期、時段、輸入及資料範圍，使用相同資料在本站逐棒重播。只有取得原生證據且重播相符的範圍可標記通過。若無法取得原生輸出、重現相同輸入或比對有差異，逐項記錄原因並保留待驗證。原生重跑出現不同結果時，保留各次匯出與已查到的輸入差異。手冊和推導值僅用於定位差異及本機回歸測試。

以本站行情驗收 v6 指標、策略、函式庫及資料請求，涵蓋日、週、月及 1、5、10、15、30、60 分鐘 K，包含跨股與跨週期請求。財報數值驗收涵蓋本站已有欄位映射、發行人財報或部署清冊的台股欄位與期間。依實際比對的商品、語法、週期及欄位記錄相容結果。

單獨使用 `--all-versions` 可查閱通用歷史清單，包括 v5、v6 的財報 ID 與適用期間、經濟指標及地區代碼，也標示官方支援中心與語言手冊在財報期間上的差異。使用 `PINE_DATA_REGISTRY_FILE` 指向本站已登錄來源的 JSON 清冊可另外核對商品、欄位、期間、單位及來源。登錄狀態與數值驗證分別記錄。[官方資料請求手冊](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/) · [官方財報欄位](https://www.tradingview.com/support/solutions/43000564727-what-financial-data-is-available-in-pine/)

版本 v3–v6 的名稱來自官方公開手冊，共 2,687 個版本項目。v1–v2 使用固定版 OpenPineScript 的次級索引，尚缺完整官方版本清單。HMA 的對照使用上游保存的 TradingView v4、v5、v6 輸出，兩個參數長度在暖機後合計比對 507 筆，絕對誤差門檻為 0.0000001。[HMA 對照檔](https://github.com/be-thomas/OpenPineScript/blob/a796015632c9b1120fe55f285616adbb924f754e/conformance/common/golden/hma_floor_BTCUSDT.1D.json)

### 可重跑的跨引擎比對

台積電常規交易時段的 39 份原生匯出涵蓋日、週、月及 1、5、10、15、30、60 分鐘 K。v4 至 v6 已核對盤中、盤前及盤後旗標。v5、v6 另核對首末棒、常規時段首末棒、前一棒與缺值，以及日 K 取得的小時棒陣列。只計算最後 12 根的小時或分鐘 K 時，即使從盤中開始，第一根計算棒仍標為首棒。條件式函式中的時段前值則取自該函式前一次執行。本站用相同行情比對 54,127 個欄位值，包含 1,771 個缺值，修正後全部相符。v1 至 v4 的七個不支援欄位案例亦核對了原生拒編訊息和行欄。[原稿、圖表匯出與回放觀測](../testdata/pine-tv-taiwan-session-flags-20261127.json)

在 TradingView 單步回放 2026 年 11 月 25 至 26 日的小時 K，上午及中午的最新棒均未標為末棒，最後一根 13:00 至 13:25 的棒才標為末棒。17 次資料視窗觀測分別以單一歷史截點和連續更新重播，其中 8 筆也有完全相同的本站 OHLCV 和時段可獨立核對。三組共 378 個欄位值均相符。報告保留每次觀測的價量變化，以及本站價量未能配對的欄位。盤後時段與交易所實際逐筆更新仍待核對。[修正前結果](../testdata/pine-site-taiwan-session-flags-20261127-before.json.gz) · [逐棒與回放報告](../reports/pine-taiwan-session-flags.json)

台積電 300 根日 K 的開高低收、成交量與交易時段相同。六版原稿均已逐棒核對收盤價與五日均線、五日與二十日均線的交叉訊號，以及兩條線相等或當棒價格缺值的情況。雙向交叉在兩線相等時保留上一次不相等的相對位置，避免兩線碰觸後回到原側也報成交叉。v4 至 v6 另核對固定與變動長度的振幅、整數與浮點數、全零和全負窗口。九份錯誤原稿涵蓋首棒長度為零、首棒長度缺值和第九根棒長度變為負數。本站回報的錯誤代碼、棒次和訊息均與原生診斷一致。v4 的本站編輯器另標示原稿行欄。[原稿與 TradingView 匯出](../testdata/pine-tv-taiwan-cross-ranges-20261127.json)

同批 v4 至 v6 原稿在台積電日 K 上請求 00981A 的週均線、週振幅與交叉訊號，核對四種 `gaps` 和 `lookahead` 組合。每版有 248 根日 K 可以比對。六個歷史週的成交量不一致，最後一週仍在形成，報告逐週保留差異。當週或前週缺少可核對輸入的日期均排除。十二份正常執行的原稿合計比對 86,376 個欄位值，包含 13,101 個缺值。修正前有 14,951 個差異，修正後全數相符。這批輸出涵蓋已收棒行情。[修正前結果](../testdata/pine-site-taiwan-cross-ranges-20261127-before.json.gz) · [各版逐棒與診斷報告](../reports/pine-taiwan-cross-ranges.json)

台積電的價格來源已在 TradingView 原生驗證版面逐版執行。Pine v1 至 v6 的 `hl2`、`hlc3`、`ohlc4`，以及 v5、v6 的 `hlcc4`，各自核對當棒與 `[1]` 前棒。54 組案例涵蓋日、週、月與 1、5、10、15、30、60 分鐘。另匯出同商品各週期的收棒時間與成交量，本站只計入完整 OHLCV 與時間邊界一致的已收棒行情。使用原生行情重播的 165,240 個值及本站相同行情的 81,100 個值全數相符。首筆缺前置行情、成交量不同及形成中等情況保留在報告中。這批證據涵蓋一般 K 線的歷史價格來源。[原始碼與原生匯出索引](../testdata/pine-tv-taiwan-price-sources-20261126.json) · [逐棒報告](../reports/pine-taiwan-price-sources.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-price-sources.cjs web/dist/pine-preview reports/pine-taiwan-price-sources.json
node --experimental-strip-types scripts/pine-taiwan-volume-history.cjs web/dist/pine-preview reports/pine-taiwan-volume-history.json
node --experimental-strip-types scripts/pine-taiwan-timeframe-flags.cjs web/dist/pine-preview reports/pine-taiwan-timeframe-flags.json
node --experimental-strip-types scripts/pine-taiwan-true-range.cjs web/dist/pine-preview reports/pine-taiwan-true-range.json
node --experimental-strip-types scripts/pine-taiwan-quartiles.cjs web/dist/pine-preview reports/pine-taiwan-quartiles.json
node --experimental-strip-types scripts/pine-taiwan-pivot-levels.cjs web/dist/pine-preview reports/pine-taiwan-pivot-levels.json
node --experimental-strip-types scripts/pine-taiwan-panel-constants.cjs web/dist/pine-preview reports/pine-taiwan-panel-constants.json
node --experimental-strip-types scripts/pine-taiwan-cross-ranges.cjs web/dist/pine-preview reports/pine-taiwan-cross-ranges.json
node --experimental-strip-types scripts/pine-taiwan-session-flags.cjs web/dist/pine-preview reports/pine-taiwan-session-flags.json
node --experimental-strip-types scripts/pine-taiwan-hour-grid.cjs web/dist/pine-preview reports/pine-taiwan-hour-grid.json
node --experimental-strip-types scripts/pine-taiwan-assignments.cjs web/dist/pine-preview reports/pine-taiwan-assignments.json
node --experimental-strip-types scripts/pine-taiwan-assignments.cjs web/dist/pine-preview reports/pine-taiwan-typed-assignments.json typed
node --experimental-strip-types scripts/pine-taiwan-strategy-account.cjs web/dist/pine-preview reports/pine-taiwan-strategy-account.json
node --experimental-strip-types scripts/pine-taiwan-strategy-account.cjs web/dist/pine-preview reports/pine-taiwan-strategy-fees.json fees
node --experimental-strip-types scripts/pine-taiwan-strategy-account.cjs web/dist/pine-preview reports/pine-taiwan-strategy-sizing.json sizing
node --experimental-strip-types scripts/pine-taiwan-strategy-account.cjs web/dist/pine-preview reports/pine-taiwan-strategy-positions.json positions
node --experimental-strip-types scripts/pine-taiwan-volume-pressure.cjs web/dist/pine-preview reports/pine-taiwan-volume-pressure.json
node --experimental-strip-types scripts/pine-taiwan-window-momentum.cjs web/dist/pine-preview reports/pine-taiwan-window-momentum.json
node --experimental-strip-types scripts/pine-taiwan-window-momentum.cjs web/dist/pine-preview reports/pine-taiwan-stochastic.json stochastic
node --experimental-strip-types scripts/pine-taiwan-signal-markers.cjs web/dist/pine-preview reports/pine-taiwan-signal-markers.json
node --experimental-strip-types scripts/pine-taiwan-signal-markers.cjs web/dist/pine-preview reports/pine-taiwan-marker-glyphs.json glyphs
node --experimental-strip-types scripts/pine-taiwan-signal-markers.cjs web/dist/pine-preview reports/pine-taiwan-stock-sizes.json stock-sizes
node --experimental-strip-types scripts/pine-taiwan-drawing-constants.cjs web/dist/pine-preview reports/pine-taiwan-drawing-constants.json
node --experimental-strip-types scripts/pine-taiwan-field-selectors.cjs web/dist/pine-preview reports/pine-taiwan-field-selectors.json
node --experimental-strip-types scripts/pine-taiwan-field-selectors.cjs web/dist/pine-preview reports/pine-taiwan-strategy-constants.json strategy-constants
node --experimental-strip-types scripts/pine-taiwan-field-selectors.cjs web/dist/pine-preview reports/pine-taiwan-mixed-oca.json mixed-oca
node --experimental-strip-types scripts/pine-taiwan-field-selectors.cjs web/dist/pine-preview reports/pine-taiwan-volume-format.json volume-format
node --experimental-strip-types scripts/pine-taiwan-field-selectors.cjs web/dist/pine-preview reports/pine-taiwan-format-constants.json format-constants
node --experimental-strip-types scripts/pine-taiwan-field-selectors.cjs web/dist/pine-preview reports/pine-taiwan-quote-strings.json quote-strings
node --experimental-strip-types scripts/pine-taiwan-twenty-week.cjs web/dist/pine-preview reports/pine-taiwan-twenty-week.json
node --experimental-strip-types scripts/pine-taiwan-trix.cjs web/dist/pine-preview reports/pine-taiwan-trix.json
node --experimental-strip-types scripts/pine-taiwan-plot-styles.cjs web/dist/pine-preview reports/pine-taiwan-plot-styles.json
node --experimental-strip-types scripts/pine-taiwan-candle-paths.cjs web/dist/pine-preview reports/pine-taiwan-candle-paths.json
node --experimental-strip-types scripts/pine-taiwan-relative-v3.cjs web/dist/pine-preview reports/pine-taiwan-relative-v3.json
node --experimental-strip-types scripts/pine-taiwan-timeframe-seconds.cjs web/dist/pine-preview reports/pine-taiwan-timeframe-seconds.json
node --experimental-strip-types scripts/pine-taiwan-timeframe-seconds.cjs web/dist/pine-preview reports/pine-taiwan-calendar-transitions.json calendar-transitions
node --experimental-strip-types scripts/pine-taiwan-legacy-calendar-deltas.cjs web/dist/pine-preview reports/pine-taiwan-legacy-calendar-deltas.json
node --experimental-strip-types scripts/pine-taiwan-declared-main-period.cjs web/dist/pine-preview reports/pine-taiwan-declared-main-period.json
node --experimental-strip-types scripts/pine-taiwan-nested-ticker.cjs web/dist/pine-preview reports/pine-taiwan-nested-ticker.json
node --experimental-strip-types scripts/pine-taiwan-exchange-volume.cjs web/dist/pine-preview reports/pine-taiwan-exchange-volume.json
node --experimental-strip-types scripts/pine-taiwan-timeframe-arguments.cjs web/dist/pine-preview reports/pine-taiwan-timeframe-arguments.json
node --experimental-strip-types scripts/pine-taiwan-chart-types.cjs web/dist/pine-preview reports/pine-taiwan-chart-types.json
node --experimental-strip-types scripts/pine-taiwan-issuer-profiles.cjs web/dist/pine-preview reports/pine-taiwan-issuer-profiles.json
node --experimental-strip-types scripts/pine-taiwan-weekly-merge-inputs.cjs web/dist/pine-preview reports/pine-taiwan-weekly-merge-inputs.json
node --experimental-strip-types scripts/pine-taiwan-price-math.cjs web/dist/pine-preview reports/pine-taiwan-price-math.json
node --experimental-strip-types scripts/pine-taiwan-legacy-merge-options.cjs web/dist/pine-preview reports/pine-taiwan-legacy-merge-options.json
node --experimental-strip-types scripts/pine-taiwan-named-palette.cjs web/dist/pine-preview reports/pine-taiwan-named-palette.json
node --experimental-strip-types scripts/pine-taiwan-weekdays.cjs web/dist/pine-preview reports/pine-taiwan-weekdays.json
node --experimental-strip-types scripts/pine-taiwan-weekdays.cjs web/dist/pine-preview --check-revisions
node --experimental-strip-types scripts/pine-taiwan-peer-prices.cjs web/dist/pine-preview reports/pine-taiwan-peer-prices.json
node --experimental-strip-types scripts/pine-taiwan-peer-prices.cjs web/dist/pine-preview reports/pine-taiwan-peer-calendar.json pine-tv-taiwan-peer-calendar-20261126.json
node --experimental-strip-types scripts/pine-taiwan-currency-literals.cjs web/dist/pine-preview reports/pine-taiwan-currency-literals.json
node --experimental-strip-types scripts/pine-taiwan-currency-codes.cjs web/dist/pine-preview reports/pine-taiwan-currency-codes.json
node --experimental-strip-types scripts/pine-taiwan-common-shares.cjs web/dist/pine-preview reports/pine-taiwan-common-shares.json
node --experimental-strip-types scripts/pine-taiwan-holder-profiles.cjs web/dist/pine-preview reports/pine-taiwan-holder-profiles.json
node --experimental-strip-types scripts/pine-taiwan-currency-literals.cjs web/dist/pine-preview reports/pine-taiwan-dollar.json pine-tv-taiwan-dollar-20261126.json
```

台積電日 K 的六份 Pine v1 至 v6 原稿各自比較四棒窗口的百分位排名、最近秩、線性插值。兩組輸入分別使用每日收盤減開盤，以及每週三設為 `na` 的同一數列。19 根計算區間與 4 根前置棒共 3,036 個繪圖值相符，包含 954 個缺值。另以 v4 和 v6 驗證窗口長度為 `na`，兩種百分位函式在 11 月 23 日產生缺值，後續各棒亦相符。這組長度測試另比對 152 個繪圖值。[原始碼與 TradingView 匯出](../testdata/pine-tv-taiwan-quartiles-20261126.json) · [逐棒報告](../reports/pine-taiwan-quartiles.json)

上述三個函式的窗口長度為零時，TradingView 在第一根執行到該呼叫的 K 棒回報 `RE10001`。v4、v6 的動態長度測試則在第 4 根 K 棒變成 −2 時才回報。百分位排名的長度變成 `na` 時回報 `RE10003`。本站修正前會讓這 26 個案例繼續執行，修正後的錯誤代碼、棒序與訊息全數相符，v5、v6 另核對原生編輯器顯示的行號。[重播指令](../scripts/pine-taiwan-quartiles.cjs)

v5、v6 的腳本另透過兩層函式重排 `source`、`length`、`percentage` 具名參數。各版在同一段 19 根日 K 的三個數列、收棒時間與成交量逐棒相符。TradingView 匯出的第一根圖表索引是 7,554，本站的 300 根重播從 0 起算，兩邊在 11 月 23 日同一根 K 棒回報錯誤。六個診斷的呼叫位置都依序指向 `measure():4`、`nested():6`、`#main():8`。[原生數值與呼叫堆疊](../testdata/pine-tv-taiwan-quartiles-20261126.json)

另在 300 根台積電日 K 上逐版核對百分位排名的完整精度。12 種窗口長度介於 3 和 29 棒，每個結果均先核對當棒及整段前置行情。修正前的 20,490 個值中有 9,870 個與原生匯出的完整數值不同。引擎現在先將符合條件的棒數乘以 100，再除以窗口長度，保留結果供下一個 Pine 運算使用。六版的 20,490 個值逐一相等，此項驗收使用直接數值相等判斷。[修正前的逐欄差異](../testdata/pine-site-taiwan-quartiles-20261126-before.json) · [修正後的逐棒報告](../reports/pine-taiwan-quartiles.json)

跨商品測試在台積電日、週、月與一小時圖上，以六版原稿請求 00662 日 K 與週 K 的當棒、前棒價格及來源時間。直接從 00662 圖表核對 298 根已收日 K 和 299 根已收週 K，兩次原生匯出重疊處的 OHLCV 與時間全數一致。24 組案例在原生行情重播的 83,642 個值與本站相同輸入的 48,076 個值均相符。比對涵蓋各版本預設的合併行為，報告保留來源欄位、每欄筆數與排除原因。[原稿及匯出](../testdata/pine-tv-taiwan-peer-prices-20261126.json) · [逐棒結果](../reports/pine-taiwan-peer-prices.json)

在台積電日 K 執行 Pine v1 至 v4 原稿，用 16 個幣別常數逐一命名輸出欄，並與字串比較。前三版的 `currency.USD == "USD"` 為假，`currency.USD == 'USD'` 為真。v4 的兩種寫法都為真。四版的 `currency.NONE` 欄名都是 `NONE`。20 支腳本分別核對常數、引號、串接、變數、輸入與函式回傳值，297 根相同 OHLCV 及交易時段的已收日 K 共 93,852 個值相符。v3 另核對三則編譯錯誤的階段與完整訊息。原生診斷視窗未提供位置，此批驗收只計入可核對的訊息與階段。[原始腳本和原生輸出](../testdata/pine-tv-taiwan-currency-literals-20261126.json) · [修正前差異](../testdata/pine-site-taiwan-currency-literals-20261126-before.json) · [逐棒報告](../reports/pine-taiwan-currency-literals.json)

台積電原生圖表上，`currency.TWD` 可在 v6 作為欄名並參與字串比較，v1 至 v5 編譯時會拒絕此識別字。`syminfo.currency` 在 v4 至 v6 讀出台股的報價幣別 `TWD`，v1 至 v3 會回報未宣告。4 支成功執行的腳本共 3,861 個值相符，22 組編譯診斷與當次台股原生訊息一致。相同 v5 的 `currency.CNY` 原稿在兩份原生紀錄中均被拒絕，11 月 24 日的 BTCUSDT 記錄指向 `currency.CNY`，11 月 26 日的台積電圖表指向 `currency`。兩次的商品與日期不同，訊息差異的原因待釐清。[台股原稿與對照](../testdata/pine-tv-taiwan-dollar-20261126.json) · [逐棒及診斷報告](../reports/pine-taiwan-dollar.json) · [舊參考紀錄](../testdata/pine-tv-btcusdt-fx-20261124.json)

參考資料固定於 OpenPineScript 提交 `a796015632c9b1120fe55f285616adbb924f754e`。在專案根目錄執行下列指令。第一個參數為該版本的 examples 或 conformance 目錄，第二個為本站的驗證版建置。測試透過 Playwright 執行，可在 web 目錄用 `npx playwright install chromium` 安裝 Chromium，或用環境變數 `PINE_BROWSER_PATH` 指定本機瀏覽器。[參考資料與原始腳本](https://github.com/be-thomas/OpenPineScript/tree/a796015632c9b1120fe55f285616adbb924f754e/conformance)

語言報告也讀取下列 PineTS 提交中的矩陣參考測試。若參考資料放在其他目錄，執行 `pine-language-parity.cjs` 時可在報告路徑之後傳入 `matrix-submatrix-defaults-concat-return.test.ts` 的路徑。[v5 矩陣原碼與 TradingView 預期值](https://github.com/LuxAlgo/PineTS/blob/7b6a48e1abbb3a15768fdb7978cec09fb3f6e299/tests/namespaces/matrix/matrix-submatrix-defaults-concat-return.test.ts)

```sh
node web/tests/browser/pine-series-parity.cjs .local/pine-doc-examples/conformance web/dist/pine-preview reports/pine-series-parity.json
node web/tests/browser/pine-native-synthetic-charts.cjs web/dist/pine-preview tmp/pine-native-synthetic-charts.json
node --experimental-strip-types scripts/pine-taiwan-renko.cjs web/dist/pine-preview reports/pine-taiwan-renko.json
node web/tests/browser/pine-strategy-parity.cjs .local/pine-doc-examples/conformance web/dist/pine-preview reports/pine-strategy-parity.json
node web/tests/browser/pine-margin-parity.cjs .local/pine-doc-examples/conformance web/dist/pine-preview reports/pine-margin-parity.json
node web/tests/browser/pine-session-parity.cjs .local/pine-doc-examples/conformance web/dist/pine-preview reports/pine-session-parity.json
node web/tests/browser/pine-legacy-series.cjs .local/pine-doc-examples/conformance web/dist/pine-preview reports/pine-legacy-parity.json
node web/tests/browser/pine-language-parity.cjs .local/pine-doc-examples/conformance web/dist/pine-preview reports/pine-language-parity.json
node web/tests/browser/pine-volume-parity.cjs .local/pine-doc-examples/conformance web/dist/pine-preview reports/pine-volume-parity.json
node web/tests/browser/pine-ta-parity.cjs .local/PineTS-7b6a48e1abbb3a15768fdb7978cec09fb3f6e299/tests/namespaces/ta/data web/dist/pine-preview reports/pine-ta-parity.json
node web/tests/browser/pine-footprint-parity.cjs .local/PineTS-7b6a48e1abbb3a15768fdb7978cec09fb3f6e299/tests/namespaces/request-footprint-tv.fixture.json web/dist/pine-preview reports/pine-footprint-parity.json
python scripts/pine-security-inputs.py .local/pine-security-inputs
node web/tests/browser/pine-security-parity.cjs .local/pine-doc-examples/conformance .local/pine-security-inputs web/dist/pine-preview reports/pine-security-parity.json
node web/tests/browser/pine-native-price-currency.cjs web/dist/pine-preview tmp/pine-native-price-currency.json
node web/tests/browser/pine-request-depth-parity.cjs .local/pine-doc-examples/conformance .local/pine-security-inputs web/dist/pine-preview reports/pine-request-depth-parity.json
node web/tests/browser/pine-dataset-syntax.cjs web/dist/pine-preview reports/pine-dataset-syntax.json
node --experimental-strip-types scripts/pine-taiwan-corporate-calendar.cjs web/dist/pine-preview reports/pine-taiwan-corporate-calendar.json
python scripts/pine-twse-block-history.py
node --experimental-strip-types scripts/pine-taiwan-etf-volume.cjs web/dist/pine-preview reports/pine-taiwan-etf-volume.json
node --experimental-strip-types scripts/pine-taiwan-halts.cjs web/dist/pine-preview reports/pine-taiwan-halts.json
node --experimental-strip-types scripts/pine-taiwan-bar-states.cjs web/dist/pine-preview reports/pine-taiwan-bar-states.json
node --experimental-strip-types scripts/pine-taiwan-function-history.cjs web/dist/pine-preview reports/pine-taiwan-function-history.json
node --experimental-strip-types scripts/pine-taiwan-scope-history.cjs web/dist/pine-preview reports/pine-taiwan-scope-history.json
node web/tests/browser/pine-native-fiscal-statements.cjs web/dist/pine-preview tmp/pine-native-fiscal-statements.json
node web/tests/browser/pine-native-currency.cjs web/dist/pine-preview tmp/pine-native-currency.json
node web/tests/pine-drawing-limits.mjs .local/pine-doc-examples/conformance web/dist/pine-preview reports/pine-drawing-limits.json
node web/tests/browser/pine-corpus.cjs .local/pine-doc-examples/examples web/dist/pine-preview reports/pine-corpus.json
```

序列報告包含 7 支 v5 原始腳本、97 條輸出序列，每條 2,475 根 K 棒。報告同時檢查時間戳、第一個有效值和每一個缺值。策略報告共 13 個案例。10 份 v5／v6 匯出逐筆核對交易及腳本執行當下的部位。v4 使用 300 根日 K，對上游從 TradingView 明細抄錄的 9 筆交易核對方向、時間、數量、價格與損益，金額精度到分。另有 v5／v6 部分移動停損的 Pine Logs，各自比對 3,368 根日 K。v6 使用匯出時的初始資金 100,000。[v4 成交明細](https://github.com/be-thomas/OpenPineScript/blob/a796015632c9b1120fe55f285616adbb924f754e/conformance/common/strategy_v4_trades_golden.test.ts) · [策略設定](https://github.com/be-thomas/OpenPineScript/blob/a796015632c9b1120fe55f285616adbb924f754e/conformance/common/strategy_harness_golden.test.ts)

跨週期報告用 Binance 分鐘檔和逐筆成交重建 BTCUSDT 的 5,462 根五分 K，並逐根比對 TradingView 匯出區間的 999 根歷史棒及最後一根形成中的棒。31 個欄位涵蓋 1 分 K 陣列、1 小時行情、均線、歷史範圍和時間戳。交易所下載檔與圖表紀錄有六個原始價格或成交量欄位不同，報告列出時間、週期和雙方數值。重播採用圖表當時記錄的這六個輸入，形成中棒的截止點另由逐筆成交量確認。[原始腳本與匯出資料](https://github.com/be-thomas/OpenPineScript/tree/a796015632c9b1120fe55f285616adbb924f754e/conformance/v5/parity) · [Binance 歷史行情](https://github.com/binance/binance-public-data)

官方 v5 的請求計數範例使用原始腳本，依手冊在 5,184 根 BTCUSDT 五分 K 上核對 25,920 個輸出。兩個等同的 42 分鐘請求只載入一次行情。函式的日 K 與週 K 呼叫各自綁定資料，未使用的請求不讀取資料。兩種跨週期請求都保留歷史索引。重複的低週期陣列請求共用行情，各自回傳可修改的陣列。相同指標表達式的共用仍需核對含使用者狀態或條件執行的案例。[v5 請求計數範例](https://www.tradingview.com/pine-script-docs/v5/error-messages/#script-requesting-too-many-securities)

Pine v5、v6 在進階分析預設每支腳本可用 40 個不同資料請求。Pine v6 可在套用前選擇 64。相同主圖的請求也計入，跨週期、低週期、財報及公司事件共用計數。匯入的函式庫有自己的請求作用域，本機測試涵蓋與主腳本相同引數的情形。第 64 及第 65 個不同請求已有本站回歸測試，仍待具該額度的 TradingView 帳號同窗對照。[v6 請求上限](https://www.tradingview.com/pine-script-docs/writing/limitations/#number-of-calls) · [TradingView 請求唯一性規則](https://www.tradingview.com/support/solutions/43000745852-i-see-the-the-script-executes-too-many-unique-request-function-calls-error/)

在 TradingView 驗證版面執行 50 份台股 v5、v6 原碼，以相同台積電日 K 重播 24 份圖表。928 個值相符，其中跨股迴圈另核對同泰的 16 根日 K 開收時間與收價。11 月 24 日同泰成交量在本站缺值，該欄未被測試腳本讀取。拆股分子和分母使用本站已收錄的 0050 分割公告。26 份超額診斷的發生階段及 40 筆上限均相符。修正前有 19 份腳本的通過或拒絕情形不同。[原始碼、原生匯出與診斷](../testdata/pine-tv-taiwan-request-budget-20261125.json) · [逐棒報告](../reports/pine-taiwan-request-budget.json)

確定保留的 v5 固定請求超額時，在編譯階段拒絕。未使用的第 41 筆會略去，同一函式帶入 41 組不同常值引數時則會拒絕。v5 動態及本批 v6 的固定與動態請求在執行時拒絕。重複呼叫、明寫預設參數及本批純函式重用共用配額。`"D"`、`"1D"`、空週期字串，以及空商品字串與圖表商品 ID 各有獨立計數。執行時的同幣匯率回傳 1，v5 固定模式在編譯期仍計入該呼叫。

另在同一驗證版面執行 24 份 v5、v6 巢狀 `request.security()` 原碼，以台積電與同泰 2026 年 11 月 3 日至 24 日的日 K 核對 14 份圖表、848 個值及 10 份超額診斷的階段與上限。動態內層請求會繼承次要環境的空商品參數，並依實際使用的商品計數。明確指定同一商品的內層請求可以共用。若同一運算也用在主圖輸出，主圖取值另計。固定模式共用主圖綁定，v5 固定函式的回傳值也納入編譯期計數。修正前有 12 份腳本在接受或回報超額的階段不同。巢狀低週期陣列的請求額度、函式庫內請求和 64 筆上限仍待原生邊界對照。[原始碼、原生匯出與診斷](../testdata/pine-tv-taiwan-nested-requests-20261125.json) · [逐棒報告](../reports/pine-taiwan-nested-requests.json)

重跑使用 `TestPineTaiwanPeriodDailyInputs` 與 `TestPineTaiwanLowerTimeframeInputs` 測試所輸出的同份日誌。

```sh
node --experimental-strip-types scripts/pine-taiwan-request-budget.cjs web/dist/pine-preview tmp/pine-taiwan-request-budget-replay.json tmp/pine-taiwan-request-budget-api.log
```

動態請求的編譯檢查允許迴圈改變商品與週期，並拒絕運算式依賴當前迴圈變數或其中改變的值。函式庫的請求運算式也不能透過私有函式依賴匯出參數。關閉動態請求時，已核對 v5 條件區塊中的非匯出包裝函式，以及 v6 關閉時的不同規則。四支股票切換及十組外匯成交量案例使用合成外部資料與原始 v5 指標，並另測 v6 預設啟用動態請求。動態模式下，首次即時更新所切換的新週期會報錯，財報及經濟欄位也須先在歷史棒請求，同一資料集可在形成中的棒繼續使用。[v5 動態請求](https://www.tradingview.com/pine-script-docs/v5/concepts/other-timeframes-and-data/#dynamic-requests) · [v6 版本轉換](https://www.tradingview.com/pine-script-docs/migration-guides/to-pine-version-6/#dynamic-requests)

原始 v5 `htfPrices()` 函式庫由 v5 和 v6 指標匯入，依 Binance 的 24 根五分 K 及同源週 K 核對 192 個已確認開高低收值，涵蓋 UTC 換週前後。固定歷史索引依所請求行情計算，函式庫對主圖週期的檢查仍可拒絕相同週期。這批新案例依公開手冊推導預期值，函式庫的同窗 TradingView 匯出、較複雜運算式的求值與舊版非動態請求的提取順序仍待核對。[範例函式庫](https://www.tradingview.com/pine-script-docs/v5/concepts/other-timeframes-and-data/#in-libraries) · [TradingView 函式庫限制](https://www.tradingview.com/pine-script-docs/concepts/libraries/#exporting-request-calls)

個股頁可直接貼上匯入 `TradingView/ta/14`、`TradingView/RelativeValue/4`、`TradingView/RelativeValue/3` 或 `TradingView/ZigZag/9` 的腳本。匯入時先找個人腳本庫中作者、名稱、版本都相同的原稿，再查本站隨附版本。其他版本可在個人腳本庫登錄有權使用的原稿。

以空白腳本庫從台積電個股頁貼上 v5、v6 兩份 ZigZag 趨勢指標原稿，兩次都從本站取得指定的第 9 版原碼。2026 年 11 月 3 日至 20 日參與計算的 14 根日 K，其日期、開高低收與扣除鉅額交易的成交量逐棒符合 TradingView 匯出。11 月 20 日收盤時，兩版各 20 個圖例讀值全部相符。[兩版原稿及原生匯出索引](../testdata/pine-tv-taiwan-zigzag-20261125.json) · [個股頁瀏覽器驗證](tests/browser/pine-workspace.cjs)

2026 年 11 月 24 日取得 `TradingView/RelativeValue/4` 的公開 v6 原碼，並用 v5、v6 指標在 TradingView 執行同一版函式庫。引擎在編譯時依引數型別與位置選擇同名覆載，各個呼叫保留自己的歷史。修正前五個案例把布林重設條件當作週期字串，全部無法執行。[函式庫發布頁](https://www.tradingview.com/script/cZnSLls2-RelativeValue/) · [官方覆載規格](https://www.tradingview.com/pine-script-docs/language/user-defined-functions/#function-overloads) · [原碼及匯出索引](../testdata/pine-tv-taiwan-library-20261124.json)

覆載修正後，台積電兩個 30 分 K 案例合計仍有 108 處差異。TradingView 的直接測試顯示，在升冪陣列搜尋 `na` 時，缺值位於有限值之後，有缺值的陣列使用 `binary_search_rightmost()` 會回傳第一個缺值的前一格。修正後，台積電日 K、台積電與同泰 30 分 K 的五組函式庫案例，以及三組整數、浮點、重複值與空陣列搜尋案例，共 4,800 個同輸入欄位全部相符。改用本站行情後，2,164 個具備相同暖機輸入的欄位亦相符。同泰的抽樣分鐘 K 在這批案例的暖機起點有差異，仍留待核對。[逐棒報告](../reports/pine-taiwan-libraries.json) · [重播指令](../scripts/pine-taiwan-libraries.cjs)

2026 年 11 月 27 日已從 TradingView 的 Pine Editor 取得完整 `ta/14` 公開原稿。引擎先前會在 `switch` 分支內的跨週期請求誤報 `tickPosVol` 未宣告。修正多回傳值的名稱解析後，台積電 30 分、60 分及同泰 30 分三份原稿都能執行，使用可重現原生結果的分鐘行情，每份 54 根 K 棒的 1,620 個欄位全部相符，包括動態均線、Donchian 通道、相對量及日週累積量差。[ta 發布頁](https://www.tradingview.com/script/BICzyhq0-ta/) · [原生日誌](../testdata/pine-tv-taiwan-library-20261124.json) · [逐棒與分鐘行情對照](../reports/pine-taiwan-libraries.json)

台積電的兩份原生日誌會隨使用的分鐘行情產生不同結果。以 11 月 24 日另存的 1 分 K 重播，30 分有 141 處、60 分有 89 處差異。把其中 24 個半小時區間換成 11 月 26 日匯出的 694 根分鐘 K，兩組差異均歸零；同日稍後的原生快照含 693 根，兩組分別有 142 與 88 處差異。本站留存的分鐘行情在暖機期也有差異，報告分別保存各次結果。[694 根的原生快照](../testdata/pine-tv-taiwan-zigzag-inputs-20261126.json) · [693 根的原生快照](../testdata/pine-tv-taiwan-zigzag-revisions-20261126.json)

公開頁面目前只顯示 `RelativeValue/4` 原稿。對指定 `/3` 的匯入，本站使用依公開版改作的實作。以未改寫的 v5 與 v6 原稿在台積電日 K 與 30 分 K 各核對 64 根，2,304 個原生欄位全部相符。本站具備相同暖機輸入的 1,332 個欄位也全部相符。v6 原稿另經 `ta/14` 間接匯入第 3 版，日 K 的 512 個原生欄位及 504 個同輸入本站欄位相符。第一根就重設空陣列時，出錯的 K 棒與訊息相符，完整原生堆疊與錯誤碼仍待核對。即時未收棒投影仍待原生驗證。[兩版原稿、匯出與診斷](../testdata/pine-tv-taiwan-relative-v3-20261127.json) · [巢狀匯入日 K 原稿及原生匯出](../testdata/pine-tv-taiwan-ta14-readout-20261127.json) · [重播報告](../reports/pine-taiwan-relative-v3.json)

在 TradingView 以 v5、v6 腳本原樣匯入 `TradingView/ZigZag/9`，使用本站相同的台積電 16 根日 K 和 48 根三十分 K，另核對跨股取值用到的同泰 16 根日 K。14 份重播的 4,224 個值全部相符，包含匯出型別的建構、複製、集合欄位、轉折時間、價格及累計量。26 組最終線段和標籤的座標相符。8 份原生診斷的階段與訊息相符，涵蓋方法未讀取第一個參數，以及跨週期運算中的繪圖呼叫。修正前有 684 個值及 16 組繪圖對照不同。[ZigZag 發布頁](https://www.tradingview.com/script/bzIRuGXC-ZigZag/) · [原碼與匯出索引](../testdata/pine-tv-taiwan-zigzag-20261125.json) · [重播報告](../reports/pine-taiwan-zigzag.json)

參數歷史依各呼叫位置保存。跳過 K 棒沿用最近一次值，同一根棒呼叫多次會記下最後一次值。函式內的 `bar_index[]` 以該呼叫的歷史計算，`time[]`、`close[]` 和 `volume[]` 仍讀取對應行情。兩版原生輸出都顯示動態除以零的正負結果可參與大小比較，`na()` 和 `nz()` 則依缺值處理。11 月 23 日至 24 日的另一組三十分 K 含暖機棒共有 16 個行情欄位不同，原始差異保留待驗證。[重播指令](../scripts/pine-taiwan-zigzag.cjs)

11 月 26 日用 TradingView 原樣執行 v5、v6 的 `TradingView/ZigZag/9` 測試腳本。兩版各測台積電週 K、月 K 與 1、5、10、15、30、60 分 K。包括暖機棒，1,598 根 K 棒的開收棒時間與 OHLCV 均與本站行情相同。本站重播的 30,040 個繪圖值、234 組線段和標籤的座標及 234 筆標籤文字全數相符。[原始碼及 16 份原生日誌](../testdata/pine-tv-taiwan-zigzag-periods-20261126.json) · [逐棒報告](../reports/pine-taiwan-zigzag-periods.json) · [重播指令](../scripts/pine-taiwan-zigzag-periods.cjs)

同一支三十分 K 腳本原樣重跑後，同區間的 TradingView 原生資料有 3 個行情欄位和 18 個成交量相關繪圖值改變。兩份匯出各自使用當次原生行情重播，360 個繪圖值均相符。原生完整清單確認六組線段與標籤。11 月 23 日 10:00 形成兩個轉折，逐棒匯出只記得最後一個，重播檢查現以實際轉折序號比對。[兩次匯出及完整物件日誌索引](../testdata/pine-tv-taiwan-zigzag-inputs-20261126.json) · [差異追查報告](../reports/pine-taiwan-zigzag-inputs.json)

追查涵蓋 11 月 20 日 10:30 至 11 月 24 日 13:00 的 24 根三十分 K。第二次原生匯出和本站有 15 個三十分 K 行情欄位不同。一分 K 有 113 個共同時間的欄位數值不同，本站另有 11 根成交量大於零的 K 棒。本站一分 K 完全重建本站的三十分 K。TradingView 的一分 K 與其三十分 K 在 11 月 23 日 10:30 的收盤價及成交量有差異。`request.security_lower_tf()` 在兩邊共 9 組完整一致的來源行情上核對 1,931 個值，結果相符。[重播指令](../scripts/pine-taiwan-zigzag-inputs.cjs)

11 月 26 日 21:47 在同一商品、週期及參數下第三次執行原稿。與第二次 TradingView 匯出逐棒比對，24 根三十分 K 中有 2 個收盤價和 7 個成交量改變。18 根計算區間內的 360 個繪圖值中有 28 個改變。同期 Pine Logs 收到 693 根一分 K。本站引擎使用第三次匯出的行情重播，360 個繪圖值全部相符。使用本站保存的同區間行情時，仍有 15 個行情欄位不同，三個成交量數列合計有 28 個輸出值不同，故此案例仍待同資料驗收。[第三次匯出的原稿、行情、日誌與逐欄差異](../testdata/pine-tv-taiwan-zigzag-revisions-20261126.json)

同日在 TradingView 日 K 回放至 11 月 23 日及 24 日，兩次都以 ZigZag 原碼的預設投影設定執行，另測深度為 4 的設定。本站重播使用相同的台積電行情與前置 K 棒，並沿用原生回放末棒的未確認狀態。五份原生日誌的 2,484 個對照值全部相符，包含 20 組線段與標籤座標及其中 3 組投影。從圖表條件區塊首次讀取 `barstate.ishistory[1]` 時會取得前一根棒的狀態。函式中的動態狀態索引在各呼叫位置保留歷史。[原始碼及日誌索引](../testdata/pine-tv-taiwan-zigzag-projections-20261125.json) · [重播報告](../reports/pine-taiwan-zigzag-projections.json)

11 月 26 日查詢本站資料庫，台積電在 11 月 20、23、24 日各有 266 根官方分鐘 K。這三天的 `TaiwanStockPriceTick` 原始成交和 `finmind_minute_ticks` 逐分量檔都查到零筆。20、23 日另有 271 和 270 根抽樣分鐘資料，每分鐘有 2 至 6 次觀察，分別有 2 根、1 根的成交量缺值。24 日沒有抽樣分鐘資料。在第三次 Pine Logs 的查核時段內，雙方共有 430 根同時間且資料完整的一分 K，其中 416 根成交量不同。這段三十分 K 仍待相同行情驗收。[本站抽樣資料](../testdata/pine-site-taiwan-zigzag-sampled-20261126.json.gz) · [逐日比對](../reports/pine-taiwan-zigzag-sampled.json) · [重播指令](../scripts/pine-taiwan-zigzag-sampled.cjs)

在兩個回放窗口，Pine v5 都在 ZigZag 投影中讀取缺值圖表點的 `price` 欄位時報錯，v6 短路運算會略過該欄位。加上獨立的 v5 條件及 v5、v6 自訂物件讀寫案例，6 份原生診斷的執行階段、K 棒時間及訊息相符。診斷索引保存 TradingView 的原始絕對棒號與堆疊。[重播指令](../scripts/pine-taiwan-zigzag-projections.cjs)

台積電日 K 從 11 月 16 日連續前進至 24 日，6 次換棒各有一次收棒及一次開棒執行。以本站同一批日 K 重播，逐次送入兩次更新及合併送入一次快照的結果皆與原生執行順序一致。另以三十分 K、五分鐘步進重播兩段棒內更新，觀察到上一根投影被移除，以及投影轉為確認線段。三個回放案例共核對 68 次更新、18,581 個日誌值及 1,613 個繪圖對照，差異均為零。[原始碼與 39 份匯出](../testdata/pine-tv-taiwan-zigzag-updates-20261125.json) · [逐次重播報告](../reports/pine-taiwan-zigzag-updates.json)

兩份三十分 K 日誌各自保留回放服務產生的棒內快照。68 次更新中有 47 次可用本站日 K 或逐根彙總本站五分鐘行情重建。剩餘 21 次使用原生日誌中的回放快照。較早起算的三十分 K 案例含一筆前置量差，原生 7,549,000 股，本站 7,553,000 股，該次使用原生數值重播。另一個案例的十根前置 K 棒及 28 根起始行情相符。台股盤中逐筆更新仍待同時段原生對照。[重播指令](../scripts/pine-taiwan-zigzag-updates.cjs)

同商品、同週期的請求共用行情，依各呼叫位置獨立計算。以 Binance 的五分 K 和日 K 重播 v5、v6，涵蓋函式內的計數器、請求前後的修改、24 個獨立呼叫、同週期陣列與歷史根數上限。v6 手冊範例在請求後才遞增計數器，重播中十根棒的請求值都是 0。請求回傳的集合與物件保留各來源棒的內容，供主圖修改與讀取歷史值。[Pine 請求的變數計算範圍](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#declared-variables) · [v5 低週期運算式規格](https://www.tradingview.com/pine-script-docs/v5/concepts/other-timeframes-and-data/#requesting-intrabar-data) · [集合請求規格](https://www.tradingview.com/pine-script-docs/errors/RE10139/)

按 Binance 分鐘行情重播形成、收棒與換棒。普通變數、陣列、映射、矩陣及物件欄位從上次收棒的狀態重算，`varip` 變數與欄位保留盤中更新。歷史與即時案例合計逐棒核對 979 個值，預期值由官方手冊推導。這組案例的 TradingView 同窗匯出仍待取得。[Pine 執行模型](https://www.tradingview.com/pine-script-docs/language/execution-model/#executions-on-realtime-bars) · [物件欄位的 varip 規格](https://www.tradingview.com/pine-script-docs/language/objects/#creating-objects)

2026 年 11 月 23 日在 TradingView 網頁的台積電日 K 執行原始腳本，保存 11 月 16 日至 20 日台積電與 0050 的開收棒時間、OHLCV 及 Pine Logs。四支相同原始碼在本站重播，350 個欄位逐棒相符。v5 及 v6 的巢狀請求在測試中會保留主圖可讀取的陣列修改。v6 連結果被捨棄的請求也有這項修改。11 月 20 日內層請求在非動態模式取得台積電的 2,000，動態模式取得 0050 的 84.45。巢狀請求回傳的元組時間欄位取自相應的來源 K 棒。

低週期運算式檢查涵蓋直接讀取已重新指派的變數，以及回傳集合本身、別名、函式結果和物件欄位。v5、v6 各五支案例在發出資料請求前拒絕執行。回傳標量或包裝集合的自訂型別可執行。來源缺少區段或完全沒有可用棒時，元組的每個欄位都各自回傳空陣列。[v5 低週期運算式規格](https://www.tradingview.com/pine-script-docs/v5/concepts/other-timeframes-and-data/#requesting-intrabar-data) · [v6 低週期運算式規格](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#requesting-intrabar-data)

足跡報告另用保存的三個幣對、22 根 TradingView 足跡資料，在一分 K 上重播原週期的 44 個買量與賣量值。重播只讀取請求週期的足跡。加上主圖的足跡輸出後，三支案例均觸發單一足跡請求上限。台股另以原生價位列、分鐘行情及本站行情核對分價買賣量。[足跡跨資料集規格](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#requesting-footprints-on-other-datasets) · [台股驗證](#v6-台股成交量足跡與分價買賣量)

TradingView 網頁另有一支 v6 週 K 測試，在五根主圖日 K 都成功回傳週 K 收價加一。函式中的日 K 執行錯誤沒有觸發。補取相同商品的兩根完整週 K 後，以原始腳本重播，15 個時間與價格值都與原始日誌一致。含其他集合方法的副作用與第三根才啟用請求的暖機序列仍待同窗核對。[Pine 跨環境求值](https://www.tradingview.com/pine-script-docs/writing/profiling-and-optimization/#when-requesting-other-contexts)

歷史深度報告用 5,464 根五分 K 跑原始 v5 `calc_bars_count` 腳本。276 根匯出取樣棒包含最後一根的兩次觀察，共核對 2,493 個欄位值及全段缺值摘要。同一商品和週期的 v5 案例在有無限制請求同時存在時共用完整歷史。初次載入使用上一根確認小時棒，收到形成中棒的實際更新後開始讀取當前小時棒。匯出中的小時序列從 6,983 起算，獨立行情只補足前一小時，因此比對小時索引及累計值的相對差值。各欄位的數值行情、絕對暖機範圍與其他請求組合仍要另驗。[原始 v5 腳本](https://github.com/be-thomas/OpenPineScript/blob/a796015632c9b1120fe55f285616adbb924f754e/conformance/v5/parity/harness_security_cbc.pine)

v5、v6 的 `indicator()` 與 `strategy()` 宣告依官方順序綁定位置參數。`calc_bars_count` 限制初次計算的 K 棒數，包含形成中的最後一根。首根索引從 0 開始，即時新增的棒繼續累計。宣告指定此值時，「調整參數」的「計算」群組可改根數，0 會讀取所有已載入的棒。同版 TradingView 日誌已核對指標的三根窗口與策略的 80 根窗口。官方 40 根示例另用交易紀錄內的原始分鐘 K 驗證範圍和價格。使用者自訂函式回傳常數的寫法待驗收。[宣告規格](https://www.tradingview.com/pine-script-docs/language/declaration-statements/#calc_bars_count)

在 TradingView 網頁以 00981A 日 K 核對 Pine v5、v6 的兩種行情請求。`calc_bars_count` 的負常數會在編譯時標出位置，零或求值後為負的輸入則在執行時回報錯誤。函式可由呼叫者覆寫負預設值。v5 的 `calc_bars_count` 和 `request.security_lower_tf()` 的 `ignore_invalid_timeframe` 用具名參數傳入。24 個診斷的階段、主要訊息及有提供的編譯位置均相符，9 則日誌也逐字相符。v5 函式執行期的完整原生呼叫堆疊另存於原始紀錄，堆疊格式待驗收。[原始碼與官方輸出](../testdata/pine-tv-taiwan-request-count-20261125.json) · [重播報告](../reports/pine-taiwan-request-count.json) · [重播指令](../scripts/pine-taiwan-request-count.cjs)

資料集語法報告將 2,536 個版本與欄位組合交給實際圖表執行引擎，在五根 K 棒上分別核對 gaps_on 與 gaps_off。每支測試腳本最多核對 20 個欄位組合及兩種缺值規則，共 40 個不同請求。合成輸入包含缺值、零值、新值與其後的空檔，並依財報期間、地區及欄位精確配對。真實商品的涵蓋、地區適用性、單位及發布時序仍須獨立取得可核對的序列。[官方經濟資料欄位與地區](https://www.tradingview.com/support/solutions/43000665359-what-economic-data-is-available-in-pine/)

2026 年 11 月 24 日在 TradingView 網頁執行 Pine v5、v6，保留 BTCUSDT 日 K 與台積電日 K、一小時 K 的八份原生匯出。以同一份圖表行情及原生來源重播台灣和美國的 10 組經濟資料，兩種 gaps 與代碼變體合計核對 329,176 個值，全部相符。另以原生序列供應 `request.security()`，核對 310,920 個日線來源的開收棒時間與數值。歷史合併包括首次補入先前觀測值，以及在休市時將觀測值對齊下一個可用的主圖棒。兩版各五種無效代碼診斷均相符。報告的 `nativeEconomic` 連到原始碼與匯出，另記錄形成中的 K 棒與比較範圍。[TradingView 經濟資料請求](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#request-economic)

本站內建的 `request.economic("TW", "INTR")` 使用央行 2017 年 6 月 22 日至 2026 年 9 月 17 日的 38 筆歷史重貼現率決議，日期和利率均逐筆核對原生序列。公告決議日用於歷史落點。公告原文能確認日期，本站以台北時間當日結束作為可用時間上界，盤中時刻仍待核對。[央行決議公告](https://www.cbc.gov.tw/en/lp-1025-2-1-20.html) · [TradingView 台灣利率序列](https://www.tradingview.com/symbols/ECONOMICS-TWINTR/)

`request.economic("US", "INTR")` 使用 2017 年 7 月 26 日至 2026 年 10 月 28 日間 76 份 FOMC 公告。每筆目標區間上限與公告日期都對上 TradingView 原生序列。本站按官方公告標示的美東發布時間換算台北分析截止日，包含 2020 年兩次緊急決議。2026 年 9 月 16 日的 4% 決議於台北時間 9 月 17 日 02:00 可用，歷史序列保留原生觀測的 9 月 16 日 UTC 開棒。[聯準會 FOMC 決議](https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm) · [9 月 16 日原始公告](https://www.federalreserve.gov/newsevents/pressreleases/monetary20260916a.htm)

本站也可用 `request.security()` 請求 `ECONOMICS:USINTR` 和 `ECONOMICS:TWINTR` 的未調整日線。兩種利率使用同一筆公告值供應開高低收，成交量為缺值。在 ChatGPT 內部瀏覽器從台積電一小時圖和 BTCUSDT 日圖各取得 Pine v5、v6 原生匯出，使用實際圖表收棒時間與本站日線資料重播，23,840 個歷史結果一致。TradingView 利率商品本身限制匯出，保留兩張主圖的 Pine 輸出與可核對來源。[TradingView 美國利率序列](https://www.tradingview.com/symbols/ECONOMICS-USINTR/)

美國 `CPI` 使用 BLS 的未季調 CPI-U 總指數，`NFP` 使用同一歷史版本內相鄰兩月的季調非農就業人數差額。從 2017 年 7 月至 2026 年 10 月，111 筆 CPI 與 112 筆非農月值均和 TradingView 原生序列一致。本站以 BLS 公告時間和 ALFRED 修訂版本檢查分析日，保留 781 筆非農首次公布或修訂後的月變動。2025 年 10 月非農首次公布為 −105,000，後續修訂為 −173,000 和 −140,000。BLS 的 2020 年 5 月 11 日更正只公布日期，本站以美東當日結束作為可得時間上界。[CPI 歷史版本](https://alfred.stlouisfed.org/series?seid=CPIAUCNS) · [非農歷史版本](https://alfred.stlouisfed.org/series?seid=PAYEMS) · [BLS 2020 年更正](https://www.bls.gov/news.release/archives/jec_05082020.pdf)

透過 ChatGPT 內部瀏覽器在 BTCUSDT 日 K 和週 K 執行兩版原始碼，6,888 個欄位完全相符。2025 年 10 月 CPI 的 `gaps_on` 為缺值，`gaps_off` 保留前一期 324.8。該月非農有獨立公布與後續修訂。本站的 `ECONOMICS:USCPI` 和 `ECONOMICS:USNFP` 未調整日線另核對舊原生匯出的開收棒時間與收價。[BLS 2025 年 CPI 缺月說明](https://www.bls.gov/cpi/additional-resources/2025-federal-government-shutdown-impact-cpi-faq.htm) · [BLS 2025 年 11 月就業公告](https://www.bls.gov/news.release/archives/empsit_12162025.pdf)

本站用主計總處的物價統計月報與人力資源調查供應 `TW/CPI`、`TW/IRYY` 和 `TW/UR`，以及相同資料的 `ECONOMICS` 未調整日線。涵蓋 2017 年 7 月至 2026 年 10 月。固定分析日會保留當時的 CPI 基期與季調失業率版本。2018 年 2 月 6 日、2023 年 2 月 9 日依兩次改編的發布時間切換。224 份月報中，223 份有新聞稿公告時間。2018 年 11 月失業率以已確認的 2018 年 12 月 22 日當日結束作為可得時間上界。[物價統計月報](https://www.stat.gov.tw/News.aspx?n=3095&sms=11022) · [人力資源調查統計](https://www.stat.gov.tw/News.aspx?n=4000&sms=11040) · [2018 年改基期公告](https://www.stat.gov.tw/public/data/dgbas03/bs3/news/10701/newstotal10701.pdf) · [2023 年改基期公告](https://ws.dgbas.gov.tw/001/Upload/463/relfile/10980/230776/newstotal11201.pdf)

在 ChatGPT 內部瀏覽器用 Pine v5、v6 執行台積電日 K 和 BTCUSDT 週 K 的探針。用匯出的相同開收棒時間和月資料重播，8,944 個歷史欄位和 16 個形成中週 K 欄位完全相符。兩種 `gaps` 及 `barstate.isrealtime` 均納入核對。

主計總處資料與 TradingView 日線的 336 個觀測日期一致，月值仍有 74 筆差異，包含 CPI 14 筆、年增率 1 筆、失業率 59 筆。其中 73 筆 TradingView 數值可在較早的主計總處月報找到。2025 年 4 月 CPI 的 109.40 尚未找到相符的正式版本，本站採最新公告值 109.33。兩版的形成中週 K 使用本站資料時，`TW/UR` 的 `gaps_on` 輸出為 3.33，TradingView 匯出該欄為 `na`。報告 `nativeEconomic.dgbasMonthly` 保留這些資料與時序差異。通用資料清單另有其他經濟商品週期、即時更新及欄位待核對。台股腳本若請求本站缺少的 GDP 資料，台股驗收只核對該版 Pine 的缺值或錯誤行為。[主計總處 CPI 歷史統計](https://www.stat.gov.tw/cp.aspx?n=2665&s=2726) · [2025 年 4 月物價統計月報](https://www.stat.gov.tw/News_Content.aspx?n=2667&s=234778)

v5 繪圖配額報告直接執行原始腳本，用 TradingView 的 33 則 Pine Logs 核對 63 個物件計數，包括同一根 K 棒內連續建立標籤及進入即時棒時的狀態。測試使用合成 OHLCV，該腳本的物件數量只取決於建立順序和 K 棒狀態。這份紀錄量到的線條與標籤配額都是 10，其他配額及圖形的位置、顏色仍待逐項核對。[繪圖配額原始腳本](https://github.com/be-thomas/OpenPineScript/blob/a796015632c9b1120fe55f285616adbb924f754e/conformance/v5/parity/probe_drawing_limits.pine)

原始碼執行報告使用 96 根合成日 K。v5 盈餘範例用兩次合成 EPS 事件驗證變數與公司事件命名空間共用名稱。v5 的高點線條範例會在第一個有效樞紐出現前讀取尚未指定的線條 ID，本站回傳 `na` 並繼續產出圖層。52 支 v1–v3 舊版腳本中，50 支產出圖層，另 2 支在本站拒編，固定版本上游也將這兩份原始碼列為 TradingView 拒編。報告保存每支腳本的雜湊、執行結果及診斷。逐項清單會標記已產生圖層的原碼中出現的拼法，查找時排除字串及註解。[v5 的 `for…in` 範例](https://www.tradingview.com/pine-script-docs/v5/language/loops/) · [上游拒編紀錄](https://github.com/be-thomas/OpenPineScript/blob/a796015632c9b1120fe55f285616adbb924f754e/conformance/common/corpus_execution.test.ts#L236-L244)

舊版腳本的分時測試使用可還原每日開、高、低、收和總量的 15 分鐘合成行情，再以本站聚合程式計算其餘週期及 Heikin-Ashi。五支 v4、v5 的 ATR 文件原碼沿用相同的 96 根合成日 K 生成 Renko 或點數圖。Bitcoin 算力腳本讀取 Blockchain.com 的 96 筆 TH/s 歷史日值，測試以 UTC 日末對齊。這 815 支程式檢查腳本能否執行，逐棒數值驗收使用另列的 TradingView 匯出報告。[Blockchain.com 算力定義與來源](https://www.blockchain.com/explorer/charts/hash-rate)

語言報告比對 v5 的 2,499 根與 v6 的 2,500 根已收棒分鐘 K、跨週期序列、時間投影、字串、物件及顏色。次級週期使用已與重疊匯出核對的交易所分鐘行情暖機。成交量報告使用另一支策略記錄的 3,368 根原始日 K，列出它們與交易所輸入相差的 92 個欄位。v4–v6 的八種指標逐根核對同版匯出的 299 個絕對值，v1–v3 的 accdist 使用 v4 匯出比對。技術指標報告涵蓋 34 支 v6 原碼、925 條輸出，每條均記錄容差及首個有效值。[固定版本的技術指標資料與生成說明](https://github.com/LuxAlgo/PineTS/tree/7b6a48e1abbb3a15768fdb7978cec09fb3f6e299/tests/namespaces/ta)

在 TradingView 網頁對 v5、v6 的 17 種固定顏色分別取得五根日 K 上的 RGB 與透明度。本站以相同原始碼和行情重播，680 個通道值與原始 Pine Logs 完全相符。`color.blue` 的輸出為 `#2962FF`，與語言參考手冊一致。[v5 色碼](https://www.tradingview.com/pine-script-reference/v5/#const_color.blue) · [v6 色碼](https://www.tradingview.com/pine-script-reference/v6/#const_color.blue)

v5、v6 的 `order.ascending`、`order.descending` 在本機以顯式參數重播。升冪核對 TradingView 原始腳本的預設排序，降冪核對原始腳本的顯式引數。v5 比對價格、缺值與重複值組成的陣列，v6 比對由欄位索引選出的使用者自訂型別欄位。兩個版本合計 9,998 次對照。[v5 原始腳本](https://github.com/be-thomas/OpenPineScript/blob/a796015632c9b1120fe55f285616adbb924f754e/conformance/v5/golden/harness_v5_gaps.pine) · [v6 原始腳本](https://github.com/be-thomas/OpenPineScript/blob/a796015632c9b1120fe55f285616adbb924f754e/conformance/v6/golden/harness_v6_language.pine)

語言報告在 4,999 根分鐘 K 核對線條或方框的兩個橫座標。v5 檢查 `xloc.bar_index`，v6 交替檢查 `xloc.bar_index` 和 `xloc.bar_time`。圖層模型也核對三種重播結果各自的座標值與座標類型。[線條與方框參考手冊](https://www.tradingview.com/pine-script-docs/visuals/lines-and-boxes/)

AAPL 正常交易時段報告重播跨過美國夏令時間結束的 1,000 根已確認五分 K，以原始匯出的 90 根小時 K 和 13 根日 K 供應次級週期。匯出最早一根棒的圖表索引為 4,382，本機比對相對索引。缺少前一個時段收價的開頭 9 筆小時值和 63 筆日值不列入比較。v5 的 22,928 次比較使用同版 Pine Logs。v1–v4 的 15,712 次比較使用同一份 v5 行情及各版預設 lookahead 規則。[跨週期原始探針](https://github.com/be-thomas/OpenPineScript/blob/a796015632c9b1120fe55f285616adbb924f754e/conformance/v5/parity/harness_security_session.pine)

v4 `study(resolution=...)` 另以同一份 AAPL 匯出核對 3,081 個歷史值，涵蓋高週期預設 gaps、顯式 gaps、補值，以及低週期最後一筆。v5、v6 宣告的 `timeframe` 與 `timeframe_gaps` 有 4,162 個歷史值。高週期比對原始 `request.security` 的已確認收價，缺值模式另依匯出的小時收棒時間核對。低週期採用最後一根五分 K 的原始收價，報告保留一筆五分 K 收價 336.89 與小時 K 收價 336.79 的來源差異。形成中小時棒的顯示與確認切換有本站合成測試。v5 的 `timeframe=timeframe.period` 也可將預設值設為圖表週期。台股日週 K 宣告及位移另有同版原生驗收。即時對照仍待完成。[台股指標宣告週期](#台股指標宣告週期) · [v4 study 參考](https://www.tradingview.com/pine-script-reference/v4/#fun_study) · [v5 indicator 參考](https://www.tradingview.com/pine-script-reference/v5/#fun_indicator) · [高低週期對齊規格](https://www.tradingview.com/support/solutions/43000591555-leveraging-multi-timeframe-analysis/)

v5 的 `barmerge.lookahead_on` 和 `barmerge.lookahead_off` 各以顯式參數重播 AAPL 的小時與日線收價。3,928 個歷史值與原始 v5 匯出一致。兩種合併方式在重疊區間有 901 筆小時值和 924 筆日值不同，報告分別核對兩種常值應選到的序列。[v5 lookahead 規格](https://www.tradingview.com/pine-script-docs/v5/concepts/other-timeframes-and-data/#lookahead)

顯式 `barmerge.gaps_off` 在同一份 AAPL 匯出核對了 1,928 個小時或日線值。`barmerge.gaps_on` 另依原始時間戳檢查 2,000 個位置，其中開棒取得 89 個值，收棒取得 90 個值。AAPL 的 `gaps_on` 位置由時間戳重建。Pine v4 的 `security(..., true)` 會保留缺值，v5、v6 的 `request.security()` 會診斷布林值和錯用的另一類 `barmerge` 常值。[資料合併規格](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#gaps) · [v4 到 v5 的型別差異](https://www.tradingview.com/pine-script-docs/migration-guides/to-pine-version-5/#some-function-parameters-now-require-built-in-arguments)

2026 年 11 月 23 日在 TradingView 網頁執行六個版本的 `time()` 與適用版本的 `time_close()`。九份原生匯出涵蓋台積電五分鐘、一小時 K 與 BTCUSDT 一小時 K，累計 6,665 根 K 棒。以相同 K 棒和市場日曆重播，165,907 個值全部相符，包含 48,304 個缺值。舊版未指定星期時以週一至週五為準，夜盤依結束日套用星期。自訂分鐘棒按各段時段起點切分，末棒可在時段結束時縮短。指定單日週期時，同日兩段時段的日界線涵蓋中間休息。紐約時區樣本跨過夏令時間結束。原始 Pine、原生匯出、時段與比較筆數保存在 `nativeSessionClocks` 報告。[TradingView 交易時段](https://www.tradingview.com/pine-script-docs/concepts/sessions/)

台積電分鐘圖上的 `time_close("1W")` 和 `time_close("1M")` 以次期首個交易日的開盤作為時間邊界。`bars_back` 先按圖表自身的日曆定位 K 棒，`timeframe_bars_back` 再依請求的時段移動。10 月 22 日的最後一根圖表棒往後定位到 10 月 27 日 09:00。當腳本指定自己的星期時段時，下一根自訂棒可落在 10 月 23 日。本站以交易所日曆和臨時休市公告提供圖表投影。自訂多日期間、其他圖種及即時棒待逐棒核對。[TradingView 時間偏移](https://www.tradingview.com/pine-script-docs/concepts/time/#calculating-timestamps-at-bar-offsets) · [證交所休市日期](https://www.twse.com.tw/zh/trading/holiday.html) · [10 月 23 日臨時休市公告](https://www.sinotrade.com.tw/newweb/AnnouncementPage/?GUID=40b671e2-b134-47b2-b33a-d005b4904a9d)

2026 年 11 月 24 日用 ChatGPT 內部瀏覽器執行同一支 v6 腳本，匯出台積電九種圖表週期與環球晶日 K、五分 K 的原生日誌。這批台股分鐘 K 的最後一根連續交易棒在 13:25 結束，日線 OHLCV 仍使用含收盤撮合的正式行情。日、週、月圖查詢週期收棒時，回傳最後交易日 13:25。本站以保存的台股交易日和交易所日程處理跨週期邊界。[原生匯出索引](../testdata/pine-tv-taiwan-session-20261124.json) · [證交所集中市場交易制度](https://www.twse.com.tw/zh/products/system/trading.html?hl=zh-TW)

本站資料截止於 2026 年 11 月 23 日。環球晶的 41 筆日量差額與本站已確認的鉅額交易股數逐筆相同。套用上市與上櫃共用的非鉅額成交量規則後，環球晶樣本的 319 根日 K 全部相符。[櫃買中心成交股數定義](https://www.tpex.org.tw/storage/zh-tw/web/stock/trading/intraday_stat/intraday_trading_statD.htm)

2,361 根可按時間配對的 K 棒收棒時間全數相符，其中 2,141 根的 OHLCV 相同，原始腳本的 34,256 個值全部相符。220 根 OHLCV 輸入差異和無本站行情的區間保留待核對。重播使用本站唯讀匯出的 `official_minutes`、日線與交易日曆。報告逐筆保留輸入值、原生取樣與重播範圍。[逐棒報告](../reports/pine-taiwan-sessions.json) · [分鐘聚合重播](../scripts/pine-taiwan-replay/main.go) · [原始碼執行重播](../scripts/pine-taiwan-replay.cjs)

同日在 TradingView 的歷史週 K 上執行 Pine v1 至 v6，請求台積電及環球晶的月 K。v1、v2 核對預設與布林 `gaps`，v3 至 v6 核對 `gaps` 與 `lookahead` 的四種組合。使用 `lookahead_on` 時，跨月週按開棒月份取得月線。搭配 `gaps_on` 時，月線值出現在新月份的第一根合格週 K。比對截至 2026 年 10 月 30 日已收棒的月線，TradingView 行情重播的 96,384 個值、截短歷史重播的 96,072 個值與本站相同行情的 75,192 個值均相符，含缺值位置。形成中的即時週 K 更新與收棒後重算待逐棒核對。[原始碼及匯出索引](../testdata/pine-tv-taiwan-weekly-monthly-20261124.json) · [逐棒報告](../reports/pine-taiwan-weekly-monthly.json) · [原始碼執行重播](../scripts/pine-taiwan-weekly-monthly.cjs)

台積電和環球晶的 TradingView 原生匯出涵蓋 `2D`、`3D`、`5D`、`7D`、`2W`、`3W`、`5W`、`2M` 及 `5M`。多日 K 按各年交易日分組。2023 年 8 月 3 日、2024 年 10 月 2 日和 3 日、2025 年 12 月 25 日的休市位置仍計入這批原生多日 K 的時間邊界。本站保留實際休市日曆並補上這四個分組位置，OHLCV 只聚合實際報價。稀疏請求在第一根可見到該邊界的主圖棒回傳新值。分鐘圖的多日 `time_close()` 對齊下一組開盤，直接讀取次級 K 棒的 `time_close` 值則使用來源收棒時間。[TradingView 週期規格](https://www.tradingview.com/pine-script-docs/concepts/timeframes/) · [2023 年 8 月 3 日休市](https://www.twse.com.tw/staticFiles/news/news/tsecnews/ff80808189aab60c0189b66d9ae4008e.pdf) · [2024 年 10 月 2 日休市](https://www.twse.com.tw/staticFiles/news/news/tsecnews/8a8216d69236c2e3019248073ed90050.pdf) · [2024 年 10 月 3 日休市](https://wwwc.twse.com.tw/staticFiles/news/news/tsecnews/8a8216d69236c2e301924d2419e70054.pdf) · [櫃買中心 2025 年休市修正表](https://www.tpex.org.tw/storage/eb_data/11407/114030173911-1.pdf)

八份原生匯出以 Pine v1 至 v6 的日 K 及 v6 一小時 K 比對 1,003,288 個歷史輸出，含 88,079 個缺值，全部相符。由相同原生日線聚合的 33,831 個欄位值，以及由本站相同日線聚合的 24,752 個欄位值也相符。請求元組中的 `time`、`time_close` 直接讀取次級 K 棒。重播的 491 個收棒投影全數相符，其中一小時 K 的 `2M`、`5M` 跨年投影已修正 170 個差異。[原始碼及八份匯出](../testdata/pine-tv-taiwan-calendar-multiples-20261124.json) · [逐棒報告](../reports/pine-taiwan-calendar-multiples.json) · [重播指令](../scripts/pine-taiwan-calendar-multiples.cjs)

2026 年 11 月 26 日，在 TradingView 驗證版面以台積電日 K 與一小時 K 原樣執行 Pine v5、v6，保存七份原生日誌。原生 `time()`、`time_close()` 對執行年度之後的日期使用每週例行交易時段投影，因此一小時 K 的 `time_close("2M")` 回傳 2027 年 1 月 1 日 09:00。證交所日曆記載 2027 年的首個實際交易日為 1 月 4 日。回放停在 2025 年 12 月 30 日時，原稿仍依執行時可用的日曆投影到 2026 年 1 月 2 日。原生一小時行情上的 780 個回放輸出全數相符。該段本站分鐘行情尚缺，公開日誌已遮蔽 TradingView 回放識別碼。[原稿、圖表設定與日誌](../testdata/pine-tv-taiwan-clock-boundaries-20261126.json) · [證交所 2027 年交易日曆](https://www.twse.com.tw/holidaySchedule/holidaySchedule?queryYear=116&response=html)

本站 OHLCV 相同的 K 棒上，原有的 14,508 個無偏移時間值及 17,700 個偏移時間值全數相符。先前 `3W`、`5W` 的 124 個同輸入差異已修正。週期投影到下一年時對齊新年度第一個星期一。往回跨年時，先扣除本年已經過的週數，再用剩餘長度在上一年度定位。元旦後第一個星期一以前的交易日，回溯從上年度最後一個目標週期起算。[TradingView 偏移參數](https://www.tradingview.com/pine-script-docs/release-notes/#october-2025)

同日以一份 Pine v6 原稿在日 K、週 K、月 K 分別執行 `1W` 至 `52W` 的 `time()`、`time_close()`，偏移從 −4 至 4。2024 年初至 2026 年 11 月的 290 根原生 K 棒及其中 287 根 OHLCV 相同的本站 K 棒分別核對 271,440 和 268,632 個時間值，全部相符。更早的匯出保留在原生日誌，其中長週期回溯會超出本站快照的歷史交易日曆，仍待同來源驗證。[逐棒報告](../reports/pine-taiwan-clock-boundaries.json) · [原稿與匯出](../testdata/pine-tv-taiwan-clock-boundaries-20261126.json)

```powershell
node --experimental-strip-types scripts/pine-taiwan-clock-boundaries.cjs web/dist/pine-preview reports/pine-taiwan-clock-boundaries.json
node --experimental-strip-types scripts/pine-taiwan-clock-composition.cjs web/dist/pine-preview reports/pine-taiwan-clock-composition.json
```

同日另在 TradingView 台積電日 K、週 K、月 K 執行 Pine v6 的 `bars_back` 與 `timeframe_bars_back` 組合，並原樣執行 v5 的 `bars_back` 原稿。七份原生日誌保留連續行情、圖表設定及原始碼，核對正偏移時也檢查前兩根本站 K 棒。原生行情重播的 193,380 個時間值與本站相同行情的 191,400 個值全數相符，修正前兩組各有 554 個差異。本站快照缺少 2026 年 11 月 24 日成交量，當週與當月尚未收棒的原生匯出也與本站固定日期範圍不同。六組日週月案例各保留一根輸入差異，未計入本站通過數。[原稿、設定與七份日誌](../testdata/pine-tv-taiwan-clock-boundaries-20261126-composition.json) · [逐棒報告](../reports/pine-taiwan-clock-composition.json) · [修正前結果](../testdata/pine-site-taiwan-clock-composition-20261126-before.json)

向未來投影的日 K 使用原生日期分組所採的日曆，涵蓋這批樣本的 2025 年 12 月 25 日。週 K 先按週數定位，再查詢該週的交易邊界，春節整週休市不會多推遲一週。追加的一至五日週期、偏移 −5 至 5 測試顯示，2021 至 2023 年末的休市尾段會佔一個跨年投影位置，接著才是新年度首個交易日。這批原生輸出已逐筆保留，不以推導值作為驗收來源。

TradingView 的 v5 原生編譯器拒絕 `time()`、`time_close()` 的 `timeframe_bars_back` 名稱參數，也拒絕 `time()` 的第五個位置參數。本站已比對三份原稿的相同診斷及行列位置。v6 的有效組合由上述逐棒資料驗證。其他圖種、自訂時段及未涵蓋的偏移範圍仍待原生核對。

以 TradingView 網頁直接執行 Pine v1 至 v6 原始碼，保存 0050 與台積電的 11 份圖表匯出和 Pine Logs。同輸入重播的 1,038,751 個數值及 112 個商品 ID 全數相符。上市商品的 `ticker.heikinashi()` 回傳 TradingView 的巢狀商品 ID，`ticker.modify()` 和 `ticker.inherit()` 保留 Heikin-Ashi 設定，`ticker.standard()` 回到預設商品。[原始碼及 11 份匯出](../testdata/pine-tv-taiwan-ticker-context-20261124.json) · [TradingView 商品資料請求](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#custom-contexts)

2026 年 11 月 26 日在 TradingView 驗證版面原樣執行 Pine v5、v6 腳本，以台積電日 K 請求 00662 分割前後的日 K、週 K 和 Heikin-Ashi。`ticker.inherit()` 的來源沒有修飾時，保留目標的圖表、時段與還原設定。來源有修飾時，依原生輸出包入目標代號。巢狀代號無法解析時，所測的 `request.security()` 與 `request.security_lower_tf()` 在 `ignore_invalid_symbol=true` 時回傳 `na`。同一批匯出也核對了 `ticker.inherit()`、`ticker.heikinashi()` 和 `ticker.standard()` 的具名引數。[原始碼、圖表設定與八份 Pine Logs](../testdata/pine-tv-taiwan-ticker-inherit-20261126.json)

用本站快照重播 11 根相同台積電日 K，2,632 個可比欄位、96 筆代號或狀態輸出及 v5、v6 的運行診斷相符。修正前有 390 個逐棒欄位及 48 筆代號或狀態不同。11 月 24 日的快照缺成交量，以及 Heikin-Ashi 暖機起點之前的輸入，仍列待驗證。[逐棒報告](../reports/pine-taiwan-ticker-inherit.json) · [修正前重播](../testdata/pine-site-taiwan-ticker-inherit-20261126-before.json)

```powershell
node --experimental-strip-types scripts/pine-taiwan-ticker-inherit.cjs web/dist/pine-preview reports/pine-taiwan-ticker-inherit.json testdata/pine-site-taiwan-ticker-inherit-20261126-before.json
```

在同一台積電日 K 版面核對 `ticker.new()` 與 `ticker.modify()` 的 `backadjustment`、`settlement_as_close` 三種設定。兩版將設定保留在商品代號，台積電與 00662 仍使用同一條台股報價序列。`adjustment.splits` 照常還原 00662 分割前的價格及成交量。七份原生匯出用 11 根相同主圖日 K 重播，3,707 個逐棒欄位和 111 筆代號相符。11 月 24 日的成交量缺值仍排除於同輸入比較。[原稿及 Pine Logs](../testdata/pine-tv-taiwan-ticker-stock-options-20261126.json) · [TradingView 選項規格](https://www.tradingview.com/pine-script-docs/release-notes/#august-2024)

Heikin-Ashi 把已修飾代號包成內層字串時，v5、v6 的日週 K 和低週期陣列請求會回報版本各自的運行診斷，即使 `ignore_invalid_symbol=true`。v6 會在逐棒執行前驗證固定代號。當 `volume < 0` 分支未觸發時，固定代號仍會觸發診斷，逐棒決定的代號則可跑完原稿。常數為 `false` 的分支、沒有使用回傳值的請求，以及未呼叫的函式都有可執行的原生案例。14 則診斷相符，包含先前待查的 v6 原稿。另一支 v6 先後顯示兩個不同的無效代號，本站重播與其中一次相符，診斷順序仍待驗證。[逐棒及診斷報告](../reports/pine-taiwan-ticker-stock-options.json) · [修正前重播](../testdata/pine-site-taiwan-ticker-stock-options-20261126-before.json)

```powershell
node --experimental-strip-types scripts/pine-taiwan-ticker-stock-options.cjs web/dist/pine-preview reports/pine-taiwan-ticker-stock-options.json testdata/pine-site-taiwan-ticker-stock-options-20261126-before.json
```

在 00981A 日 K 上核對 Pine v1 至 v6 的 Renko、線形突破、點數圖與 Kagi 識別字串。本站接受交易所前綴或直接輸入台股代號，也能把 Pine 產生的識別字串及腳本內原樣貼上的字串交給 `security()` 或 `request.security()` 取得行情。v1 至 v4 各有 300 根日 K 的原生輸出，四種識別字串及兩種方式請求的固定格距 Renko 收盤值均相符。v5、v6 另外核對了具名參數、ATR 期數小數、百分比模式、交易時段修飾、跨股繼承及請求內的 `syminfo.tickerid`。[原始碼及匯出](../testdata/pine-tv-taiwan-renko-20261125.json) · [逐棒報告](../reports/pine-taiwan-renko.json)

同一支 v6 腳本在 TradingView 重跑後，75 根日 K 輸入與行情輸出一致，只有 `ticker.modify()` 與 `ticker.inherit()` 回傳的兩個百分比 Renko 字串欄位順序不同。本站可讀取兩種順序，目前回傳的是重跑與其他修飾案例一致的順序。字串逐字比較的結果仍列待驗證。本站歷史資料的時間範圍及成交量差異也留在報告中。[兩次匯出](../testdata/pine-tv-taiwan-renko-20261125.json) · [兩種字串順序](../reports/pine-taiwan-renko.json)

本站獨立行情的日、週、月 K 共 139,902 個可比欄位相符，其中包括 0050 預設分割還原、顯式分割還原、原始線及台股延長時段的 15:00 收棒。0050 分割前最後一日的原始收盤 188.65 回傳為 47.1625，原始成交量 31,483,080 股回傳為 125,932,320 股。修正停牌期間的開收棒後，新增 56 個相符欄位。2,987 次次級資料列比對因來源行情不同而排除。分割前後的本站分鐘歷史及延長盤的分鐘收棒仍缺同輸入驗證。[逐棒報告](../reports/pine-taiwan-ticker-context.json) · [本站唯讀行情](../testdata/pine-site-taiwan-ticker-context-20261124.json.gz) · [重播指令](../scripts/pine-taiwan-ticker-context.cjs) · [證交所分割公告](https://www.twse.com.tw/rwd/zh/announcement/announcement_detail?id=E7448C2030A711F0AC832D9568472C08&response=json)

原生除息前後的數值比對顯示，單次現金股利價格乘數須先取至小數第八位。採用同一除息前收盤價的 10,412 個日 K 價格欄位全數相符。0050 於 2024 年 1 月 17 日除息使用的前收盤仍有來源差異，證交所及本站為 131.65，TradingView 匯出為 131.64999。該事件前的歷史值繼續保留為資料差異。本站部分區段也缺少完整企業行動涵蓋證據。[逐棒報告](../reports/pine-taiwan-ticker-context.json) · [證交所 0050 日行情](https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY?date=20240101&stockNo=0050&response=json)

台積電及環球晶的 v5、v6 實測涵蓋宣告 `calc_bars_count` 後的日、週、月請求、跨股等週期、巢狀請求與低週期陣列。預設請求以主圖宣告的根數按週期長度換算並向下取整，月以 31 天計。75 根週 K 會讀取 16 根月 K，76 根週 K 會讀取 17 根。顯式正整數可指定次要行情長度，同一商品及週期的呼叫共用較長的範圍。歷史低週期 `lookahead_on` 在真正的首根子棒落到可計算範圍以外時回傳 `na`，低週期陣列仍回傳範圍內的子棒。顯式零值及執行時的負數會產生運行錯誤，常數負值會產生編譯錯誤。`int(na)` 採用預設值。[原始碼及原生匯出](../testdata/pine-tv-taiwan-calculated-bars-20261124.json)

這批已用獨立匯出的台股行情重播 67,725 個值，包含原先兩組 320、321 根的起始棒，差異為零。本站相同行情重播的 5,841 個值、11 筆原生診斷與兩組接受 `int(na)` 的案例也相符。盤中逐次更新、其他週期及不同交易時段待擴充同輸入樣本。[逐棒報告](../reports/pine-taiwan-calculated-bars.json) · [原始碼執行重播](../scripts/pine-taiwan-calculated-bars.cjs)

在 2026 年 11 月 23 日的 TradingView 網頁直接取得台積電 11 月 16 日至 20 日的同版 Pine Logs。以五根日 K、兩根週 K 及 25 根 60 分 K 重播 v5、v6 腳本，核對高、低週期請求中 `gaps` 與 `lookahead` 的四種組合。四根日 K 的原始收價各異於當日最後一根 60 分 K，重播保留各來源收價。行情及合併的 660 個值、色彩的 680 個值與週 K 測試的 15 個值合計 1,355 個，皆與日誌相符。即時合併與重新載入仍待逐棒核對。

另從 TradingView 網頁下載六個版本在台積電五分鐘圖上的原生結果，並獨立匯出兩分鐘與三分鐘 OHLCV。重播累計 2,582 根主圖 K，135,416 個繪圖及陣列結果全部相符。歷史低週期棒依自己的收棒時間歸入主圖，包含主圖收棒時刻。09:04 到 09:06 的兩分鐘 K 歸入 09:05 的主圖棒。舊版 `security()` 與現行 `request.security()` 都依各版的 `lookahead` 定義選取歷史子棒。v5、v6 的 `request.security_lower_tf()` 同時比對陣列長度、每筆時間、OHLCV、前一根收價及三期均線。兩版各有 2,439 根子棒的時間與行情可和獨立匯出對上。[TradingView 低週期請求](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#requesting-intrabar-data)

歷史低週期請求在既有來源棒數上限內保留可用的較早行情，供跨過主圖起點的子棒及運算式暖機使用。較高週期用 `ignore_invalid_timeframe=true` 請求陣列時，v5、v6 匯出顯示兩個回傳的陣列 ID 均為 `na`。v6 未檢查 ID 就呼叫 `array.size()` 會在第一棒出現運行時錯誤，本站重播已核對同類診斷。其餘週期組合、交易時段的即時收盤邊界與不同訂閱方案的來源棒數上限仍待逐項核對。[TradingView 無效週期行為](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#requestsecurity_lower_tf)

2026 年 11 月 24 日在 TradingView 執行 v5、v6 的同版原碼，保留台積電、同泰與富邦 NASDAQ 的 28 份原生匯出。16 個執行案例涵蓋日 K 及六種分鐘 K，含停復牌的空陣列和在 13:25 縮短的 K 棒。當主圖的商品或週期條件成立，自訂函式若只依賴請求來源的資料，就在該來源上獨立計算。修正後 874,490 個可核對相同輸入的陣列欄位全部相符，修正前有 422,810 個差異。[原始腳本、圖表設定與匯出索引](../testdata/pine-tv-taiwan-lower-timeframes-20261124.json) · [逐棒報告](../reports/pine-taiwan-lower-timeframes.json)

另以本站歷史 K 棒 API 經 `createPineFeed` 重播。8,081 根主圖棒與 13,886 組子棒陣列可核對相同輸入，共 367,851 個欄位相符。台積電的分鐘行情來自 12 個交易日的正式分鐘資料，同泰與富邦 NASDAQ 的分鐘行情使用本站快照。三期均線只在已確認前兩根子棒的報價時納入同輸入比對。[本站唯讀快照](../testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz) · [API 重播輸入測試](../internal/httpapi/pine_lower_timeframes_test.go) · [重播指令](../scripts/pine-taiwan-lower-timeframes.cjs)

台積電 11 月 23 日有七根一分 K 出現在跨週期陣列。再次執行僅輸出該日的 v6 腳本，兩次獨立一分 K 匯出的 258 根棒一致，兩份都缺少這七根棒。本站正式行情有七根，其中 09:59 的成交量是 84,000 股，原生陣列為 79,000 股。來源差異、即時陣列、零成交棒及未限制請求深度的 v6 記憶體診斷仍待驗收。[一分 K 再次匯出](../testdata/pine-tv-taiwan-lower-timeframes-20261124-direct-minute-v6.json) · [逐棒報告](../reports/pine-taiwan-lower-timeframes.json) · [原生診斷](../testdata/pine-tv-taiwan-lower-timeframes-20261124.json)

2026 年 11 月 26 日在 TradingView「Pine 相容性驗證」版面執行八個 v5、v6 案例，保存原稿與 Pine Logs。台積電 11 月 3 日至 20 日的 14 根日 K 可核對台積電與同泰的同週期物件陣列。11 月 16 日至 17 日的 20 根台積電 15 分 K 可核對同股 5 分 K 的物件欄位、內部價格陣列與前一根主圖棒的陣列。另在 18 根 15 分 K 核對兩版靜態與動態的巢狀請求，經 30 分 K 取得 5 分 K 的物件陣列，包含 13:25 收盤縮短的子序列。本站相同行情的 8,956 個欄位逐棒一致。[原始碼、原生匯出與圖表設定](../testdata/pine-tv-taiwan-intrabar-objects-20261126.json) · [逐棒報告](../reports/pine-taiwan-intrabar-objects.json)

兩版都會在編譯時拒絕直接用 `array.from()` 或條件式回傳陣列。本站修正條件式的型別檢查，四個診斷案例的結果與原生一致。同泰 5 分 K 的原生匯出有 47 根，本站有 46 根，其中 11 根只在原生、10 根只在本站，另有 36 根的行情欄位不同。把獨立匯出的原生同泰 5 分 K 交給同一引擎，兩版結果皆一致。本站同泰分鐘行情的同輸入驗收仍待核對。這批範圍涵蓋歷史棒，形成中陣列與其他商品的時段仍待原生比對。[重播程式](../scripts/pine-taiwan-intrabar-objects.cjs)

```sh
go test ./internal/httpapi -run '^TestPineTaiwan(LowerTimeframeInputs|PeriodDailyInputs)$' -count=1 -v > tmp/pine-taiwan-intrabar-objects-api.log
node --experimental-strip-types scripts/pine-taiwan-intrabar-objects.cjs web/dist/pine-preview tmp/pine-taiwan-intrabar-objects-replay.json tmp/pine-taiwan-intrabar-objects-api.log
```

2026 年 11 月 26 日在 TradingView 原樣執行 Pine v5、v6。台積電 5 分 K 請求台積電與鴻海的一分 K，另以獨立分頁記錄台積電一分 K 的開收時間、量價與棒狀態。畫面標示延遲 15 分鐘，兩個分頁的首批盤中紀錄在約 09:20 到達。v6 換至 09:05 主圖棒時，09:25:00.408 先取得空陣列，其後同股一分 K、鴻海一分 K 分別到達。這三次執行的主圖時間與 OHLCV 完全相同。[原碼、圖表設定與原生匯出](../testdata/pine-tv-taiwan-live-intrabars-20261126.json)

兩版共保存 13 份原生日誌。用兩版最後的盤中與重載匯出重播 284 次執行，18,007 個可核對欄位一致，涵蓋棒狀態、`varip` 計數、低週期陣列、歷史索引及繪圖值。兩版各有一次換棒時陣列為空，`request.security()` 已取得上一根主圖範圍內的一分 K。該筆行情可在早於換棒時點的獨立一分 K 匯出核對，加入重播後兩版結果皆一致。重載後，四根已收棒的主圖及兩組子棒行情都改變。兩次匯出各用當次行情重播。v5 重載時使用另外匯出的 09:20 主圖棒核對棒狀態，保存相同區段的量價欄位。[逐次重播與行情差異](../reports/pine-taiwan-live-intrabars.json)

本站實際採樣中，09:01:50.213 至 09:02:02.622 的台積電主圖及同股一分 K 相同，鴻海子棒收價由 209.5 變為 209。經行情端點的分鐘彙總重播，跨股更新通知由零次增為一次，主圖交付維持一次。形成中的主圖會監看腳本請求的跨股低週期行情，並在該行情先到時重算。以可相互核對的本站資料比對 1,007 個欄位，涵蓋前一交易日兩根歷史棒及一次盤中主圖量價。253 份本站快照中，開盤一分 K 缺棒，09:01 的成交量為缺值，也沒有同時對上主圖與兩組子棒的盤中快照。盤中同輸入驗收仍待核對。[本站採樣與逐次比對](../reports/pine-taiwan-live-intrabars.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-live-intrabars.cjs web/dist/pine-preview tmp/pine-taiwan-live-intrabars-replay.json
```

2026 年 11 月 25 日在 TradingView 網頁重跑 v5、v6 原始碼，保存七份執行輸出、七個診斷及 7,852 根台積電原生日 K。兩版的 `if` 與 `switch` 可回傳可相容的整數和浮點數。以 `if` 執行動作的寫法也通過。當函式回傳的分支混用 `void` 與 `series string`，本站與原生的三個案例在同一行、欄回報相同診斷。七個可執行案例各用同樣的 16 根本站日 K，共 656 個日誌與繪圖欄位逐棒相符。[原始碼與匯出索引](../testdata/pine-tv-taiwan-conditional-limits-20261125.json) · [逐棒報告](../reports/pine-taiwan-conditional-limits.json)

字串串接在 v5 的 4,096 與 v6 的 40,960 邊界均逐棒相符，超過一字元時在相同的棒中止。v5 的中文加表情符號以 UTF-16 單元計長度。本站讓 `ta.sma()` 保留浮點運算結果供 `str.tostring()` 格式化。台積電 11 月 10 日請求一分 K 的 265 根子棒，共 2,385 個原生字串欄位相符，修正前有 165 處差異。本站有 230 根子棒的行情和均線暖機輸入相同，2,070 個欄位全數對上，另 35 根保留來源差異。原 v5 長字串腳本在棒索引 7,841 的診斷同為 4,113 字元。執行時診斷的來源行欄、呼叫堆疊與其他字串產生方式仍待驗收。[TradingView 字串規格](https://www.tradingview.com/pine-script-docs/concepts/strings/) · [逐棒報告](../reports/pine-taiwan-conditional-limits.json)

2026 年 11 月 25 日在 TradingView 網頁執行 v5、v6 原始碼，取得台積電週 K 與月 K 的四份 Pine Logs。11 月 9 日至 24 日，每個案例請求台積電六種分鐘 K 與同泰一小時 K，以原生主圖和陣列行情重播的 128,392 個欄位全部相符。四份原生陣列與前一次獨立分鐘匯出各有 106 個欄位差異，兩次輸出均已保存。[原始腳本、圖表設定與匯出索引](../testdata/pine-tv-taiwan-period-intrabars-20261125.json) · [逐棒報告](../reports/pine-taiwan-period-intrabars.json)

原本站快照缺台積電 11 月 24 日不含鉅額的成交量。之後從本站資料庫唯讀取得該日成交量 13,213,039 股，以及兩筆鉅額交易共 1,711,695 股。本站價格 API 重播回傳 11,501,344 股。更新本次重播輸入後，兩版的三根週 K 和一根月 K 主圖都與原生匯出相符，全部同輸入欄位共 109,232 個，逐棒一致。台積電分鐘行情的時間和報價差異、同泰少一根小時 K，以及形成中 K 棒的逐筆更新仍待驗收。[本站成交量快照](../testdata/pine-site-taiwan-period-volume-20261125.json) · [證交所日成交明細](https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY?date=20261101&response=html&stockNo=2330) · [逐棒報告](../reports/pine-taiwan-period-intrabars.json)

將 `TEST_DATABASE_URL` 指向測試用 PostgreSQL，從專案根目錄建置驗證版並重播台股案例。[週月 K 重播](../scripts/pine-taiwan-period-intrabars.cjs)

```sh
mkdir -p tmp
npm --prefix web run build -- --mode pine-preview --outDir dist/pine-preview
go test ./internal/httpapi -run '^TestPineTaiwan(LowerTimeframeInputs|PeriodDailyInputs)$' -count=1 -v > tmp/pine-taiwan-period-api.log
node --experimental-strip-types scripts/pine-taiwan-period-intrabars.cjs web/dist/pine-preview tmp/pine-taiwan-period-replay.json tmp/pine-taiwan-period-api.log tmp/pine-taiwan-period-api.log
node --experimental-strip-types scripts/pine-taiwan-conditional-limits.cjs web/dist/pine-preview tmp/pine-taiwan-conditional-limits-replay.json tmp/pine-taiwan-period-api.log
node --experimental-strip-types scripts/pine-taiwan-close-oca.cjs web/dist/pine-preview tmp/pine-taiwan-close-oca-replay.json tmp/pine-taiwan-period-api.log
node --experimental-strip-types scripts/pine-taiwan-stop-limit.cjs web/dist/pine-preview tmp/pine-taiwan-stop-limit-replay.json tmp/pine-taiwan-period-api.log
node --experimental-strip-types scripts/pine-taiwan-legacy-stop-limit.cjs web/dist/pine-preview tmp/pine-taiwan-legacy-stop-limit-replay.json tmp/pine-taiwan-period-api.log
```

用 TradingView 網頁實跑 Pine v1 至 v6，保存台積電和 00662 的 22 份日、週、月、五分與一小時圖表輸出。2026 年 11 月 16 日台積電週 K 上的 00662 日線請求，使用歷史 `lookahead_on` 取到停牌前 11 月 10 日的收盤 23.56 元與對應三期均線。00662 在 11 月 17 日復牌後，`gaps_on` 的請求在首根可見 K 棒取得台積電停牌期間已確認的高週期資料。修正後，同原生輸入的 462,816 個 `security` 欄位及 7,662 個低週期陣列欄位全部相符。修正前有 74 個差異。[六版原始碼與匯出索引](../testdata/pine-tv-taiwan-halts-20261124.json) · [逐棒報告](../reports/pine-taiwan-halts.json) · [富邦 00662 分割及停牌公告](https://www.twse.com.tw/zh/ETFortune/announcement?company=A00010&date=20260910&fund=00662&seq=1&type=other)

本站依證交所交易日曆建立週、月 K 的開收棒，OHLCV 仍以實際成交日計算。00662 的 11 月 9 日當週最後報價為 11 月 10 日，週 K 於 11 月 13 日 13:25 收棒。復牌當週的週 K 於 11 月 16 日 09:00 開棒，第一筆日線報價在 11 月 17 日。這兩根週 K 的時間與 OHLCV 及本站同輸入重播的 192,217 個欄位均相符。對照窗口欠缺本站 00662 分鐘資料。[本站唯讀行情](../testdata/pine-site-taiwan-halts-20261124.json.gz) · [逐棒報告](../reports/pine-taiwan-halts.json)

在 TradingView 網頁執行原樣的 Pine v1 至 v6，匯出 27 檔台灣上市櫃股票與 ETF 的 13 份樣本。10 檔跨價格級距商品當天回傳的最小跳動單位，均符合本站的開盤競價基準價。台積電在該次驗收回傳 5 元，環球晶的基準價為 460.5 元，收在 506 元當天仍回傳 0.5 元。本站依分析日取得競價基準價，缺值時使用此前最近一筆有效的原始收盤價。舊版 `security()` 在次級商品上取得該商品的價格精度。[上市股票報價單位](https://twse-regulation.twse.com.tw/tw/law/DOC01.aspx?FLCODE=FL007304&FLNO=62) · [上櫃交易制度](https://www.tpex.org.tw/zh-tw/mainboard/trading/rules/system.html) · [ETF 交易制度](https://wwwc.twse.com.tw/zh/products/securities/etf/overview/rules.html)

使用同一批原生行情重播，價格精度、日週 K 與 60 分 K 的取整和字串、v5 與 v6 的 24 筆模擬交易，共 125,813 個欄位均相符。以本站行情獨立重播另核對 98,023 個欄位，21 個差異集中在 0050 策略的歷史成交價及累積損益。較早的原生匯出顯示 0050 在 2024 年 6 月 3 日的未調整開盤價為 168.64999 元，本站同日為 168.65 元。兩來源股數比相同，帶入分割前的半格價格時仍可能得到不同成交價。當時的報告涵蓋日、週 K 的本站行情。[原始腳本與匯出](../testdata/pine-tv-taiwan-price-grid-20261124.json) · [本站唯讀行情](../testdata/pine-site-taiwan-price-grid-20261124.json.gz) · [逐棒報告](../reports/pine-taiwan-price-grid.json)

11 月 27 日在台積電一小時圖重跑六版原稿。Pine v4 在 `security()` 內取整 0050 日線價格時，舊引擎在 300 根主圖棒中的 99 根多出一個浮點最小間距。例如 TradingView 回傳 106.1，舊引擎回傳 106.10000000000001。另行匯出的腳本在圖上放大計算差值，證實這項差異會傳給後續運算。同一診斷另以 v5 和 v6 語法實跑，三版在 300 根主圖棒上的價格與殘差逐棒一致。修正後，用原生匯出重播的 96,270 個欄位及用本站相同行情重播的 16,392 個欄位全部相符。兩個筆數都包含原稿與診斷腳本的重疊觀察。0050 診斷腳本有 68 根主圖棒能同時配對本站主圖和次級日線的起訖時間及完整量價，另 232 根保留輸入缺口。[六版原稿與原生匯出](../testdata/pine-tv-taiwan-hour-grid-20261127.json) · [修正前結果](../testdata/pine-site-taiwan-hour-grid-20261127-before.json.gz) · [修正後逐棒報告](../reports/pine-taiwan-hour-grid.json)

18 檔跨股價格級距樣本中，11 月 26 日的 2610、2379、00662、00981A、00791B 缺少可和本站完整配對的小時棒。查詢 8 月 28 日至 11 月 26 日的本站資料庫，這五檔各有 12 至 16 天的採樣報價，正式分鐘行情與每分鐘歷史成交量封存均為 0 天。11 月 24 日及 26 日兩次 v6 匯出有 969 筆時間及商品位置重疊，其中 959 筆完全一致，另外 10 筆的來源量價已有變動。逐棒報告保存兩次輸入及衍生欄位的差值。盤中價格級距更新仍待同輸入驗證。[本站唯讀行情](../testdata/pine-site-taiwan-hour-grid-20261127.json.gz) · [18 檔商品行情覆蓋日數與查詢](../testdata/pine-site-taiwan-hour-grid-20261127-coverage.json) · [各商品配對與兩次匯出明細](../reports/pine-taiwan-hour-grid.json)

另以兩站 OHLCV 與開收棒時間一致的 0050 日 K 核對 v5、v6 策略。2024 年 9 月 12 日的開盤 44.025 元正好位於半格，TradingView 取 44.05 元後扣除兩格滑價，空單以 43.95 元成交。本站原先以浮點跳動單位除算，少取一格。撮合改按價格刻度及最小跳動格數取整後，兩版各 31 根 K 棒的 714 個欄位全部相符，包含共 12 筆模擬交易，以及跨 2025 年 6 月分割停牌至復牌日的平倉。較早的報價精度差異仍保留在資料來源稽核中。[原樣腳本及匯出](../testdata/pine-tv-taiwan-symbols-20261124.json) · [逐棒報告](../reports/pine-taiwan-symbols.json)

同批 TradingView 匯出涵蓋 Pine v1 至 v6 的商品欄位、台股日 K、週 K 及 60 分 K 的未調整與分割調整請求。13 份匯出以原生輸入重播，277,407 個輸出及另列的 3,795 個資料情境欄位全部相符。v1 至 v3 使用 `ticker` 和 `tickerid`。v4 的 `security()` 在次級商品讀取 `syminfo`。v6 可讀取 `syminfo.isin`，v5 原生編譯會拒絕。本站在證交所及櫃買中心商品同步時寫入官方 ISIN。五檔樣本的 ISIN 均和 TradingView 相符。11 月 27 日更新商品對應後，五檔樣本的英文名稱與腳本可讀取的產業分類均已對上這批原始匯出。[證交所 ISIN](https://isin.twse.com.tw/isin/C_public.jsp?strMode=2) · [上櫃 ISIN](https://isin.twse.com.tw/isin/C_public.jsp?strMode=4) · [TradingView 商品欄位](https://www.tradingview.com/pine-script-docs/concepts/chart-information/#symbol-information)

獨立行情稽核在 0050 日線找到 106 個未調整價格欄位的來源差異，每欄相差至多 0.00002 元。同一份報告保存了寶雅分割調整在 2024 年 6 月 21 日、2025 年 7 月 15 日兩次股票股利除權及 2026 年 8 月 10 日面額變更的原始差異。完整 60 分 K 的本站獨立行情仍待補。[寶雅股票股利唯讀資料](../testdata/pine-site-taiwan-5904-stock-dividend-20261124.json) · [初次逐棒報告](../reports/pine-taiwan-symbols.json) · [櫃買中心除權息計算](https://www.tpex.org.tw/zh-tw/announce/market/ex/cal.html)

在 TradingView 網頁實際執行 Pine v1 至 v6，保存寶雅、富邦金、國泰金及其他三檔的 11 份日、週、月和 60 分 K 匯出。用同一批原生行情與事件重播，883,092 個輸出欄位全部相符。本站依各次公告的配股條件計算價格與成交量。寶雅同日配發的現金股利以除息前收盤價調整價格。用本站獨立行情確認相同開收棒和 OHLCV 後，171,960 個還原價欄位相符。v3、v4 的 `tickerid()` 與 v5、v6 的 `ticker.new()` 使用實際端點回傳的調整行情重播。舊版跨股週線另有 5,080 個結果相符。[六版原始腳本與原生匯出](../testdata/pine-tv-taiwan-share-actions-20261124.json) · [逐棒重播報告](../reports/pine-taiwan-share-actions.json) · [寶雅股利公告](https://www.poya.com.tw/investor/50/8/)

寶雅兩次無償配股事件及面額變更均逐棒對上 `request.splits()` 的回傳及落點。跨股歷史 `lookahead_off` 在 60 分 K 於除權交易日 09:00 回傳，日線在下個交易日回傳，週、月線在下一根週、月 K 回傳。富邦金 2025 年 9 月配股依每千股配 25 股調整行情，`request.splits()` 依原生資料集回傳 128 比 125。修正後，舊匯出中有差異的 14 個事件值已相符。另有 33 個 60 分 K 收盤價或成交量欄位在無已知後續調整事件時仍出現原生來源差異。[事件與還原行情逐棒報告](../reports/pine-taiwan-share-actions.json) · [證交所富邦金除權明細](https://www.twse.com.tw/zh/announcement/ex-right/twt49u-detail.html?2881,20250925) · [TradingView 拆股欄位說明](https://www.tradingview.com/support/solutions/43000629794-splits/)

本站以保存的證交所與櫃買中心除權息、減資和面額變更報表，補齊 2024 年 6 月 1 日至 2026 年 11 月 24 日的企業行動證據。驗證版的 `adjustment.splits` 與 `adjustment.dividends` 端點已能在該區間提供寶雅、富邦金、國泰金、同泰、閎暉及凱鈺的資料。現金增資使用原股東可認購的股數與認購價。減資的行情係數在恢復交易日生效，同泰的 `request.splits()` 事件於停牌日進入資料集。區間外仍須有對應來源的涵蓋證據，樂事綠能的混合除權還原係數仍待核對。[交易所原始查詢結果](../testdata/pine-official-taiwan-actions-20261124.json.gz) · [區間索引產生程式](../scripts/collect-pine-equity-actions.cjs) · [同泰減資明細](https://www.twse.com.tw/zh/announcement/reduction/twtavu-detail.html?3321,20250905)

TradingView 的五份 v5、v6 日、週、月與 60 分 K 匯出共含 4,370 根主圖棒。以原生行情逐棒重播的 694,617 個欄位相符，換用本站端點的拆股分子、分母後，61,185 個事件及圖表設定欄位也相符。凱鈺的認購係數保留小數第五位後，原生同輸入重算的 30,800 個欄位與本站獨立行情重算的 9,544 個欄位均相符。本站獨立行情的 59,024 個可比欄位尚有 2,852 個差異，集中在同泰減資前的價格與成交量係數。60 分 K 的本站獨立行情仍待核對，原生匯出間的富邦金成交量差異已保留。[原始腳本與匯出索引](../testdata/pine-tv-taiwan-rights-terms-20261124.json) · [本站唯讀行情](../testdata/pine-site-taiwan-rights-terms-20261124.json.gz) · [逐棒重播報告](../reports/pine-taiwan-rights-terms.json) · [重播指令](../scripts/pine-taiwan-rights-terms.cjs)

在 TradingView 用 Pine v5、v6 分別執行同泰、樂事綠能、巨虹與台積電自身圖表的日線或小時線請求。原生歷史匯出與新引擎重播的 895,947 個欄位相符。修正前，同泰及巨虹的 64 根小時棒在缺少主圖收盤棒時漏接上一個已確認的日線值，合計 1,536 個差異。新版在下一根可用棒交付該值，每個已確認的日線值只交付一次。十分鐘等其餘分鐘週期的同輸入稽核仍待擴充。[原始腳本與匯出索引](../testdata/pine-tv-taiwan-self-actions-20261124.json) · [逐棒重播報告](../reports/pine-taiwan-self-actions.json)

巨虹的現金增資撤銷於 2026 年 9 月 24 日 20:53:23 公告核准。從該時間起，本站依公告移除 8 月 26 日尚留在櫃買報表的原定除權事件。2021 年 8 月 2 日起的本站歷史可讀取兩種還原行情與空事件序列。巨虹歷史日線的 686 根同輸入 K 棒共核對 10,976 個還原欄位，全部相符。公告前的分析時間保留該事件的資料缺口。[公開資訊觀測站歷史重大訊息](https://mops.twse.com.tw/mops/#/web/t05st01) · [公告與櫃買原始報表](../testdata/pine-official-taiwan-action-revisions-20261124.json.gz) · [本站唯讀行情](../testdata/pine-site-taiwan-self-actions-20261124.json.gz)

樂事綠能已核對 2021 年 8 月 2 日起的四次拆股分子、分母與五次現金股利。2024 年 7 月 25 日市場因颱風休市，日線 `lookahead_on` 與小時線均於 7 月 26 日開盤取得事件，日線 `lookahead_off` 於 7 月 29 日取得。2025 與 2026 年股利沿用個別現金科目的數值精度。加入同泰的兩項 2023 年資料後，本站原有報告的 97,260 個事件與圖表設定欄位皆相符。TradingView 的同泰重播選在 2025 年 12 月 4 日時，較早已收棒資料仍含 12 月 5 日增資的 0.848427 還原因子，該批紀錄保留為不同分析資料截止日的證據。[證交所休市公告](https://www.twse.com.tw/staticFiles/news/news/tsecnews/8a8216d6906d4d340190e4a4ef640174.pdf) · [逐棒重播報告](../reports/pine-taiwan-self-actions.json) · [重播指令](../scripts/pine-taiwan-self-actions.cjs)

證交所的除權、減資及面額變更報表涵蓋同泰自 2021 年 8 月 2 日起的本站行情。`request.splits()` 已接入 2023 年 8 月的減資與同年 11 月的現金增資，並保留 2020 年 11 月 24 日的 1043 比 1000，以供 `gaps_off` 延續最後有效值。減資事件在台積電跨股日 K 於停牌首日取得，在同泰自身日 K 於復牌日取得。兩次減資的行情調整以各自復牌日為界。[證交所減資明細](https://www.twse.com.tw/zh/announcement/reduction/twtavu-detail.html?3321,20230822) · [證交所除權明細](https://www.twse.com.tw/zh/announcement/ex-right/twt49u-detail.html?3321,20231128) · [官方原始報表](../testdata/pine-official-taiwan-3321-capital-20261124.json.gz)

用兩檔主圖核對同泰的日線行情請求與拆股事件，拆股涵蓋四種合併組合。缺少 09:00 棒的 30、60 分 K 在歷史 `lookahead_on` 下會於第一根可用棒取得當日日線。週 K 遇停牌時，`lookahead_on` 可在週起點取得上一交易期最後一根日 K。修正及補錄前置 K 棒後，Pine v5、v6 的 216,313 個原生重播欄位全數相符，較修正前少 1,122 個差異。換用本站企業行動端點，49,994 個事件及設定欄位均相符。使用本站無調整 OHLCV 逐棒核對 1,079 根日 K 時，17,264 個還原欄位仍有 7,920 個差異，集中於 2023 年兩次企業行動和 2025 年減資。本站既有的 `TaiwanStockPriceAdj` 八筆對照可重算出另一組係數，原始值及三種結果都保存於報告。[Pine 原始碼與 15 份日誌](../testdata/pine-tv-taiwan-3321-capital-20261124.json) · [本站既有還原資料](../testdata/pine-site-taiwan-3321-adjusted-20261124.json) · [逐棒報告](../reports/pine-taiwan-3321-capital.json) · [重播指令](../scripts/pine-taiwan-3321-capital.cjs)

2026 年 11 月 23 日在 TradingView 的 Binance BTCUSDT 五分圖執行 Pine v1 至 v6，請求台積電兩分及三分 K。v5、v6 各驗證 1,584 根主圖 K，其中每種週期有 1,372 根主圖 K 收不到子棒，兩版都回傳空陣列。v1 至 v4 各比對 271 根主圖 K。跨市場第一根空窗若正好接在多根子棒的收盤後，使用 `gaps_on` 配合 `lookahead_on` 會在該棒取得前一主圖區間內最後收盤的子棒。更後面的空窗回傳 `na`。同一測試的 `gaps_off` 在空窗保留最近子棒的值，包括值本身為 `na` 的情況。使用無效商品時，v5、v6 的 `ignore_invalid_symbol=true` 回傳 `na` 陣列 ID，`false` 在圖表上呈現無效商品診斷。重播核對了 119,146 個相同輸入的欄位和兩版診斷。11 月 23 日 09:58 台積電兩分 K 的成交量在獨立匯出為 6,000，跨市場請求為 11,000，兩版各保留一格來源差異待查。原碼及兩種匯出均保留於 `testdata`，重播結果記錄於 `pine-security-parity.json` 的 `nativeIntrabarGaps`。[TradingView 資料請求參數](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/)

在 TradingView 重新匯出同一交易日的台積電一分圖、二分圖與 BTCUSDT 五分圖的跨市場請求。這批原生日誌的一分 K 缺 09:58 及 09:59，兩分 K 缺 09:58。09:56 兩分 K 的成交量由先前匯出的 163,000 變為 61,000，高價與收價也有變動。以獨立圖表行情及 Binance 的主圖行情重播這批跨市場日誌，42 個子棒的主圖歸屬、時間及 OHLCV 共 336 個結果全部相符。原始匯出間的差異仍待釐清，兩批資料及重播均列於 `twseIntrabarRecheck`。

2026 年 11 月 23 日 22:45:50（UTC+8）在 TradingView 的 BTCUSDT 五分圖記錄 Pine v6 的四次即時更新。兩分 K 於 22:44 開盤、22:46 收棒，主圖於 22:45 開盤。四種 `gaps` 與 `lookahead` 組合以及低週期陣列都取得這根仍在形成的兩分 K。同期三分 K 的價格更新也由陣列讀出。以 Binance 的一分 K、彙總成交與其中三筆原始成交重建行情，13 個輸入快照的時間與 OHLCV 共 91 個欄位與畫面相符。重播修正 144 個欄位差異，320 個結果全部相符。該次即時結果記錄於 `pine-security-parity.json` 的 `nativeLiveIntrabars`。[TradingView 即時低週期請求](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#lower-timeframes) · [Binance 現貨行情端點](https://developers.binance.com/en/docs/catalog/core-trading-spot-trading/api/rest-api/market)

同日在 BTCUSDT 五分圖直接執行 Pine v5，記錄 23:15 至 23:25（UTC+8）的三次開棒、兩次收棒與棒內更新，隨後重新載入相同圖表及原始碼。以 Binance 一分 K、彙總成交和 367 筆原始成交重建主圖、兩分 K 與三分 K 的時間和 OHLCV。原生即時樣本中，預設的 `request.security()` 讀取最新來源子棒，包含排定收盤超過該根主圖的三分 K。其餘合併模式和低週期陣列以子棒排定收盤篩選，`lookahead_on` 選第一根符合主圖區間的子棒。以相同輸入重播 61 筆即時更新和重載後 4 根歷史 K，修正 1,250 處即時差異後，5,788 個結果全部相符。原始碼、兩份 Pine Logs 和交易所輸入記錄於 `nativeV5Boundary`。

同日 23:50 到 23:55（UTC+8）在 TradingView 的同商品五分圖逐次記錄 Pine v6，涵蓋開棒、收棒、下一根開棒及重新載入後的三根歷史 K。588 筆即時執行中，有 348 筆在主圖時間與 OHLCV 相同時，兩分或三分 K 的請求結果有更新。以 Binance 的一分 K、彙總成交和 2,266 筆原始成交重建輸入，核對了 51,963 個狀態、行情、合併值及陣列欄位，全部相符。原生匯出與成交輸入記錄於 `nativeV6Boundary`。

本站在同商品的分鐘主圖仍形成時，偵測該區間內已請求的低週期行情變化，並通知讀取它的腳本重算。主圖收到新快照時，同一輪對相同資料的請求共用重新讀取的行情。瀏覽器整合測試保持五分 K 相同、只更新兩分 K 的來源，確認 Pine 指標以即時狀態更新。台股來源目前以十秒輪詢取得抽樣行情，來源涵蓋的時間與更新筆數仍可能與 TradingView 不同。其他週期與跨市場的即時通知行為待逐項比對。[TradingView 資料來源與執行時間軸](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#data-feeds)

2026 年 11 月 23 日在 TradingView 網頁下載 Binance BTCUSDT 一分 K 的 Pine v5、v6 原生日誌。v5 涵蓋 19:36 至 19:38 的三根 K 棒，共 299 次執行。v6 涵蓋 19:31 至 19:32 的兩根 K 棒，共 245 次執行。時間以 UTC+8 表示。兩版收棒的 OHLCV 與重載後的歷史行情完全一致。v5 在重載後重套同一份原始碼。v6 重載對照使用該次記錄的歷史區間，最後一根形成中 K 棒取同一根後續記錄的 OHLCV，只提供歷史邊界。[Pine 執行模型](https://www.tradingview.com/pine-script-docs/language/execution-model/) · [Pine Logs](https://www.tradingview.com/pine-script-docs/writing/debugging/#pine-logs)

重播比對 5,984 個即時繪圖值、55 個重載後的繪圖值，以及 9,975 個日誌欄位，共 16,014 項。逐次核對開棒、形成中更新、同值收棒、普通 `var` 回滾、`varip` 累積、上一棒取值和移動統計。v5 一次送入 299 個行情更新，其中五批同時帶來前棒收盤與下一棒開盤。引擎依收到的順序處理每個快照，在收棒後才執行新棒。v5 原碼從首個即時行情更新才記錄形成中 K 棒，重播也在該次更新核對日誌。舊版指標和次級資料集同步仍待相同的即時對照。[K 棒狀態](https://www.tradingview.com/pine-script-docs/concepts/bar-states/)

2026 年 11 月 26 日在 TradingView 的 00981A 週 K 原樣執行 Pine v1 至 v6，保留一般圖表及回放的 11 份匯出。首次載入仍在形成的週 K 時，原生回傳 `islast=1`、`ishistory=1`、`isrealtime=0`、`isnew=1`。接受 `isconfirmed` 的版本在這根棒回傳 0。v1 至 v2 拒絕此識別字，v3 開始接受。v4 開始接受 `islastconfirmedhistory`，並標記為前一棒。六份原生錯誤與本站的編譯階段和拒絕原因相符，兩邊的訊息與行欄各自保存在報告。[原始碼、圖表設定與匯出](../testdata/pine-tv-taiwan-bar-states-20261126.json)

首次載入的回放末棒由本站 11 月 16 日至 19 日的日 K 彙整，開收棒時間及 OHLCV 與 TradingView 相符。週 K 在輸入相同的 71 根棒上比對各版狀態與歷史索引，共 12,212 個輸出相符。六根歷史週 K 有 1 至 5 股成交量差異，一般圖表的形成中末棒也有收價及成交量差異，報告保留各筆差異。台積電日 K 的兩支 v1、v4 腳本另外比對 2,970 個輸出，確認函式引數 `[1]` 取自該呼叫上次執行時的值，也涵蓋函式內未執行索引的 K 棒。台股逐筆更新及收棒時的狀態仍待同輸入比對。[逐棒報告](../reports/pine-taiwan-bar-states.json)

2026 年 11 月 26 日在台積電日 K 原樣執行 17 支 Pine v1 至 v6 腳本。以開收棒時間及 OHLCV 一致的 454 根日 K 暖機與重播，各支腳本都有 297 根同輸入匯出棒，合計 45,441 個輸出相符。差異修正涵蓋 v2 至 v4 的 `if` 跳棒、v4 三元式、巢狀函式及固定和動態歷史索引。末端另外三根匯出棒超出同輸入時窗，時間保留在報告。[原始碼、圖表設定與原生輸出](../testdata/pine-tv-taiwan-function-history-20261126.json)

函式引數、區域數值變數和引用的外部數值變數依同一呼叫位置保存。索引以圖表 K 棒數向前計算，跳過的棒沿用上次保存的值。同棒的迴圈可多次執行同一呼叫，該棒最後一次寫入成為後續棒的歷史。函式每次被呼叫時會保存被索引的外部變數，即使當次內部條件沒讀取該索引。兩支 v1 腳本也在本站和 TradingView 同樣因數值 `for` 不支援而拒絕編譯。這批對照涵蓋歷史棒，各次盤中更新仍待逐筆比對。[逐棒報告](../reports/pine-taiwan-function-history.json)

同日另在台積電日 K 原樣執行 Pine v1 至 v6 的 12 支腳本。第一組讓同一序列同時作為引數及外部變數，涵蓋具名引數、巢狀函式、三元式及 `if`。第二組從台積電日 K 請求台積電週 K、00662 日 K 和週 K，核對函式跳棒後的固定或動態歷史位置，以及 v3 至 v6 在週 K 請求上同時開啟 `gaps_on` 和 `lookahead_on` 的結果。函式捕捉的歷史使用實際運算商品及週期的 K 棒。[原生腳本和匯出](../testdata/pine-tv-taiwan-scope-history-20261126.json)

四組資料共 1,096 根的時間及 OHLCV 先確認一致，再逐棒比對同一批 297 根主圖日 K 的 58,806 個欄位。修正前有 3,564 處差異，修正後全部相符。匯出最後三根主圖棒超出同輸入區間，時間留在報告。其他主圖週期與即時更新仍待同輸入核對。[逐棒報告](../reports/pine-taiwan-scope-history.json)

TradingView 網頁的另一組 BTCUSDT 一分 K 測試使用 v5 收棒策略及 v6 逐次更新策略。原封不動重播兩份原始碼，逐次核對 5,789 個日誌、圖表值或交易紀錄欄位，全部相符。比對包括同棒下一次更新市價成交、立即平倉、跨棒開盤成交、滑價、手續費與損益。v5 在收棒執行五次，重載前後各有兩筆平倉。v6 記錄 144 次執行，包含一筆形成中啟動紀錄及 143 次隨後更新，即時有三筆平倉，重載後為零。即時腳本回滾會保留已成立的委託和成交。[策略計算時機與成交規格](https://www.tradingview.com/pine-script-docs/concepts/strategies/#altering-calculation-behavior)

重播在 v5 開棒掛入原生收棒紀錄中的開盤價，並另外確認形成中不執行策略。重載邊界使用另一份 Pine 日誌所記錄的同一根 K 棒。這兩份策略都停用成交後重新計算與收盤成交選項。其他條件單的即時路徑和每筆成交的有利／不利波幅仍待同版核對。本站行情採樣頻率也會影響可供策略處理的更新數。

2026 年 11 月 24 日 00:05 至 00:10（UTC+8）在 TradingView 網頁執行 Pine v6 的逐次更新策略。以獨立 Binance 行情重播 344 筆即時執行和重載後的兩根歷史 K。主圖時間與 OHLCV 相同時，有 159 次執行讀到新的子棒資料。16 次市價單成交皆發生在主圖收到新行情的執行中。其中 9 筆委託經過合計 12 次子棒更新才成交。本站已讓這類子棒更新重算腳本並保留待成交委託。重播的 16 次成交時序、部位狀態與重載後零筆交易皆相符。[TradingView 策略執行與成交時機](https://www.tradingview.com/pine-script-docs/concepts/strategies/#calc_on_every_tick)

四次成交使用的基準價格與同次執行讀到的主圖收價相差 0.01、0.01、0.20 與 29.71 USDT。四個價格都等於當次更新的新高，並能在獨立 Binance 成交紀錄中找到。修正後的 `nativeSecondaryBroker` 重播比對 14,242 個原生輸出，包含成交價、費用及損益，全部相符。[Binance 公開成交端點](https://developers.binance.com/en/docs/catalog/core-trading-spot-trading/api/rest-api/market)

同日 00:24 至 00:26 在 TradingView 網頁下載另一支 v6 五分 K 策略的 194 筆 Pine Logs，其中 192 筆為即時執行。這支策略開啟 `calc_on_order_fills`，其中一次買入的基準價格為更新後的新低 62,758.34 USDT，當次腳本仍讀到收價 62,758.35。本站以同一批可核對的公開行情及記錄的更新時間重播原始碼，16 次成交與 8,589 個日誌、圖表及交易欄位相符。形成中的主圖單次刷新一個高低價時，待成交市價單可在該價位加滑價成交，腳本仍讀取完整 K 棒。兩個高低價同時刷新時的順序及其他訂單類型仍待原生逐筆核對。[TradingView 成交後重新計算](https://www.tradingview.com/pine-script-docs/concepts/strategies/#calc_on_order_fills)

2026 年 11 月 24 日在 TradingView 網頁執行兩個版本的 BTCUSDT 五分 K 策略。v5、v6 各測 16 個限價、停損、停損限價及互斥委託案例，錄得各 14 筆平倉。每版的 103 根五分 K 與 `request.security_lower_tf()` 回傳的 515 根一分 K 都與獨立 Binance 資料相符。四種停損限價單案例在觸發前碰到限價，其中兩種維持待成交至取消，另兩種在下一根棒成交。另有兩個互斥委託由先達到成交條件的一方成交。本站修正後重播兩支原始碼，12,764 個日誌、繪圖及交易紀錄欄位相符。這批樣本使用標準歷史 K 棒的價格路徑，成交後重算、限價成交的驗證跳數與即時條件單仍待同窗驗收。[TradingView 停損限價規格](https://www.tradingview.com/pine-script-docs/concepts/strategies/#stop-and-stop-limit-orders)

同一支 v6 策略開啟 `use_bar_magnifier` 時，TradingView 的 Plus 帳號顯示需要 Premium。自 2026 年 12 月 6 日起，本站以圖表商品的低週期 K 棒模擬歷史成交：週 K、月 K 讀日 K，日 K 與多分鐘 K 讀一分 K，最多讀最近 200,000 根。每根低週期 K 棒照一般規則走開盤、較近的極值、另一個極值、收盤，依序處理掛單，不在其間重新執行腳本；同時開啟 `calc_on_order_fills` 時，成交後的重新執行也沿這條路徑。沒有低週期資料，或低週期 K 棒未觸及圖表 K 棒高低點的 K 棒，沿用一般路徑。一分 K 目前只有 113 檔、2026 年 3 月 2 日起的資料，更早的日 K 均沿用一般路徑。依使用者決定，此項不與 TradingView 逐棒核對，列入明列待驗證。[v5 放大 K 棒規格](https://www.tradingview.com/pine-script-docs/v5/concepts/strategies/#bar-magnifier) · [v6 K 棒精細度](https://www.tradingview.com/pine-script-docs/concepts/strategies/#adjusting-historical-bar-detail)

同日另在 TradingView 的 BTCUSDT 一分 K 上核對三支開啟 `calc_on_order_fills` 的原始策略。v5 關閉每次更新時，次一價位的市價成交仍能讓腳本在開棒和棒內執行，普通 `var` 回到上一根已確認數值，`varip` 保留當棒進度。v5 開啟收盤成交時，進場價以訊號棒的收盤價和滑價計算，腳本在下一根收棒時讀到部位。v6 同時開啟每次更新和收盤成交，在下一棒開盤讀到收盤成交的新部位，並按腳本指定立即平倉。[成交後重新計算](https://www.tradingview.com/pine-script-docs/concepts/strategies/#calc_on_order_fills) · [收盤成交](https://www.tradingview.com/pine-script-docs/concepts/strategies/#process_orders_on_close)

本站重播原生的 185 次即時執行與 9 次歷史執行，7,420 個日誌值、繪圖值或交易欄位相符。三個樣本各有一、二、三筆模擬平倉。三支腳本的下單條件限定在即時棒，重載後各為零筆。v5 用已記錄的行情快照與收棒日誌中的開盤價重播。切換到行情指標後的原生匯出另外確認三根已收棒 OHLCV，沒有保留未觸發腳本的連續價格更新。即時條件單與所有歷史成交回呼組合仍待比對。

TradingView 網頁的另一組 v5、v6 日誌核對歷史成交回呼。四支原始策略各執行 79 根已收棒的 BTCUSDT 一分 K，依原碼切換次一價位與收盤成交，共記錄 328 次執行。重播比對完整 OHLCV、K 棒狀態、變數回滾、指標值與十筆模擬平倉。歷史回呼中的立即平倉依當次模擬價位加計滑價。連同三支指標對初次載入的日誌，共核對 14,512 個值，差異為零。初次載入形成中 K 棒時，指標視其為尚未確認的歷史棒，收到新行情後轉為即時棒。未限制根數的 v6 指標只匯出最後兩個時間點，重播省略該樣本的絕對棒索引。

TradingView 在 v5 編譯時拒絕 `calc_on_every_history_tick`。v6 接受該具名參數，測試帳號啟用時出現 Premium 或 Ultimate 的方案限制。本站已讓 v5 的編譯結果相符，v6 每個歷史 tick 的執行仍待實作與核對。開啟該選項時，本站顯示未實作訊息。依使用者 12 月 6 日決定，此項列入明列待驗證。[歷史 tick 執行規格](https://www.tradingview.com/pine-script-docs/concepts/strategies/#calc_on_every_history_tick)

本站的 Renko 與點數圖以所請求期間普通 K 棒的已確認 ATR 設定格距，按商品已知的最小跳動取整。`gridAtr` 對照 BTCUSDT 的 2,475 根原始日 K，包含前 13 根暖機缺值。TradingView 網頁另匯出 BTCUSDT 與 00981A 的七組 ATR 期數。底層 ATR 相符，原生成磚格距仍有差異。00981A 的 14 期格距為 0.70，本站為 1.49。TradingView 原生的 ATR 與 0.70 固定格距輸出逐棒一致，差異出在本站格距的選擇。深層歷史取樣與即時重算仍待驗收。[Renko ATR 規格](https://www.tradingview.com/support/solutions/43000502284-understanding-renko-charts/) · [點數圖 ATR 規格](https://www.tradingview.com/support/solutions/43000502276-learn-using-point-and-figure-charts/)

2026 年 11 月 25 日使用 TradingView 原生 Renko 圖表再次確認 00981A 日線 ATR 14 的 Close 格距為 0.70。4 月 10 日和 8 月 20 日開始的歷史回放亦採用 0.70，本站以各次匯出截至最後一棒的普通 K 棒計算，三個日期的格距分別為 0.79、1.09、1.57。以同一格距 0.70 重播時，本站獨立快照的 102 根磚與原生的開收價及開收時間戳全數相符。日 K 與 60 分 K 主圖以同一收棒時間核對 56,104 個跨週期讀值，結果一致。兩次回放各有最後一棒的請求結果與完整歷史匯出不同，報告保留了原值。ATR 自動選擇格距、成交量差異及即時重算仍待驗收。[原生圖表、回放與設定](../testdata/pine-tv-taiwan-renko-20261125.json) · [逐磚及格距報告](../reports/pine-taiwan-renko.json)

同日以台積電及 00981A 的日、週、60 分資料核對 12 種 ATR 期數，保存 72 組原生格距。00981A 普通 K 棒的 27,348 個 ATR 欄位與同輸入重算相符，包含暖機缺值。72 組中有 2 組符合最近一根可觀察 ATR 的最小跳動取整，6 組符合前一根。每個商品和週期的已觀察歷史中，沒有同一根 K 棒的 ATR 能以這種取整方式重現全部期數。與不設限的呼叫一起執行時，1 到 400 根的八種 `calc_bars_count` 共 11,736 筆輸出均一致。00981A 的 60 分 ATR 14 格距在一般時段為 0.65，在延長時段為 0.55。自動格距選擇仍待驗收。[原始碼與匯出](../testdata/pine-tv-taiwan-atr-windows-20261125.json) · [格距及資料深度報告](../reports/pine-taiwan-atr-windows.json)

在 TradingView 網頁保存 00981A 的 v5、v6 日、週、月、60 分 K 及台積電週 K 跨股案例。`request.security_lower_tf()` 按已確認合成 K 棒的收棒時間歸入主圖區間。日 K 同週期 Renko 保留最後一磚，60 分鐘同週期可回傳多磚。修正前 8,630 個欄位不同，重播同一份行情後 443,832 個值相符。另用本站日 K 核對雙方同輸入範圍的 59,626 個值。60 分鐘使用 TradingView 匯出的原始行情，七筆成交量差異、截止棒及盤中更新仍待以本站同輸入驗收。[原始碼與原生匯出](../testdata/pine-tv-taiwan-synthetic-intrabars-20261125.json) · [逐棒報告](../reports/pine-taiwan-synthetic-intrabars.json) · [重播指令](../scripts/pine-taiwan-synthetic-intrabars.cjs)

同批網頁對照確認 Renko 的 `time_close` 在 `array.get()` 與函式回傳中保留毫秒的小數部分。`array.join()` 依回傳陣列的 Pine 型別格式化，整數陣列使用整數文字，浮點陣列依數值採十進位或科學記號。00981A 的時間戳與台積電 v5、v6 的整數、浮點、字串及缺值，共有 243 則原生輸出一致。v5 週 K 的日誌超長診斷也與 TradingView 相符。[逐棒與格式對照](../reports/pine-taiwan-synthetic-intrabars.json)

2026 年 11 月 24 日在 TradingView 網頁以 BTCUSDT 日 K 執行 Pine v1 至 v6 的 Renko 與點數圖。ATR 參數先檢查是否在 1 到 100 之間，再捨去有效小數期數的小數部分。本站可原樣執行先前拒絕的七支腳本。針對 299 根已收棒，原生與本站各有 12,558 組小數期數對應整數期數的輸出相等。11 個超出範圍案例均在執行階段回報相同的參數及範圍訊息。原生錯誤碼與呼叫堆疊保存在參考資料。另核對 21 個期數的 6,279 個 `ta.atr()` 值，全部相符。21 個期數的 Renko 實際格距仍有差異。[原始腳本、匯出和診斷](../testdata/pine-tv-renko-parameters-20261124.json) · [逐棒報告](../reports/pine-series-parity.json)

相同的 v6 固定格距 Close Renko 腳本在兩次 TradingView 原生匯出中，299 根已收棒的主圖 OHLCV 完全相同，形成中最後一棒的收價和成交量隨時間變動。已收棒的 `lookahead_off` 合併有 1,869 個欄位前後不同。較晚的匯出與 v5、v6 明確開關動態請求的三份對照相同，這四份穩定匯出共 23,920 個值與本站相符。第一次匯出的差異和形成中的來源資料仍待核對。[兩次原生匯出與對照腳本](../testdata/pine-tv-renko-parameters-20261124.json) · [逐棒報告](../reports/pine-series-parity.json)

2026 年 11 月 24 日直接在 TradingView 網頁執行 Pine v1 至 v6 的原始腳本，保存 11 份 BTCUSDT、00981A 圖表或 Pine Logs。使用相同普通 K 棒重播 11 支原始碼，共比對 1,552,360 個值。其中九份的 17 項差異集中於 BTCUSDT 匯出時仍形成中的來源日 K，包含預先合併到較早主圖棒的點數圖資料。00981A 一小時主圖請求日線的 197,100 個值全數相符。另兩支 BTCUSDT 腳本各有 259,655 與 81,557 個差異，涵蓋原生混合請求的合併與 ATR 格距。[TradingView 非標準圖表資料](https://www.tradingview.com/pine-script-docs/concepts/non-standard-charts-data/) · [原始腳本與匯出索引](../testdata/pine-tv-synthetic-charts-20261124.json) · [逐棒報告](../reports/pine-series-parity.json)

固定格距 Renko 已支援 Pine v5、v6 的 `source="OHLC"`。TradingView 網頁的三份日 K 匯出包含 6,001 筆已確認來源的成磚記錄。同一根來源 K 可先延續、再反轉，每磚保留獨立時間戳，整股量的餘數分給當根來源 K 的前幾個價點。以本站的資料轉換及合併函式逐磚重播，42,007 個欄位與 35,225 個歷史合併值全數相符。BTCUSDT 形成中的五磚在兩份匯出合計有十筆量差。本次 v6 腳本每組日誌最多記錄 24 磚，略過的五磚由同商品同週期的較長 v5 匯出核對。[OHLC、ATR 與 PercentageLTP 原始腳本及日誌索引](../testdata/pine-tv-renko-modes-20261124.json) · [TradingView Renko 影線](https://www.tradingview.com/support/solutions/43000481040-what-do-renko-wicks-mean/)

同一批 BTCUSDT 的 v5、v6 原生日誌另記錄來源日 K 形成時各磚的 `time_close`。兩版各有五根先前的磚已有收磚時間，最後一根仍為 `na`。本站重播時保留來源日 K 的形成狀態，讓投影行情可隨更新修訂，同時讓腳本讀到已出現的收磚時間。先前缺值的十個時間戳已與原生相符。獨立的 v6 圖表匯出也用原始碼重播，修正含與不含影線的 OHLC Renko 各兩種合併設定，共四個已收棒值。投影量差與 ATR 格距仍待驗收。[TradingView 收棒時間規則](https://www.tradingview.com/pine-script-docs/concepts/time/) · [日誌索引](../testdata/pine-tv-renko-modes-20261124.json) · [逐棒報告](../reports/pine-series-parity.json)

百分比格距已接入 Renko、點數圖與 Kagi。BTCUSDT、00981A 和最小跳動 0.25 的 ES1! 原生已確認樣本，共核對 110 個百分比格距。一般格距按十進級距再取整，小於可用級距時按商品最小跳動向上取整。BTCUSDT 使用兩種合併設定的 Close Renko 日 K，以本站資料轉換及合併函式重播 54,160 個歷史百分比欄位，全部相符。原樣執行的 00981A v5、v6 腳本，其 Renko、點數圖與 v6 Kagi 的 26,280 個百分比欄位全數相符。這批資料也核對了 Close Renko 的影線門檻、HL 點數圖起點與 Kagi 剛好達到反轉價時的成線。[TradingView 百分比格距](https://www.tradingview.com/blog/en/percentage-ltp-calculation-for-renko-kagi-pnf-45635/) · [原始腳本與格距匯出](../testdata/pine-tv-price-sizes-20261124.json) · [逐棒報告](../reports/pine-series-parity.json)

BTCUSDT 的 Pine v1 到 v4 原始腳本可執行 PercentageLTP Renko 與點數圖。各版圖表匯出涵蓋 300 根日 K，暖機使用另一份同商品的 3,086 根較早日 K。比較範圍採用各自的原生匯出行情，保留匯出間的一根歷史量差及最後一棒的形成中快照。四版共 1,196 個已收棒的 Renko 收盤值相符。點數圖在形成中的來源棒及其 v1、v2 的前一根主圖棒仍有差異。同一 BTCUSDT 日 K 在混合請求中也觀察到 TradingView 回傳與單獨查詢不同的合併序列。ES1! 即時樣本有五個請求回傳與已確認格距不同的開收價差。這些差異保留在發布檢查中。

Pine v1 的 Kagi 缺少來源參數及 v4 的 Renko 多餘參數已與原生編譯診斷相符。加入 Kagi 百分比模式後，v5 仍依原生編譯結果拒絕第三個參數，v6 接受。v4 合成行情樣本使用 60 個資料請求，本站已回傳相同的編譯診斷。

舊版報告有 11 支原始腳本、132 欄、326,678 次比較。兩支 v5 策略與兩支 v5 迴圈腳本的 86,610 次比較都有同版輸出。新增的迴圈報告涵蓋 `break`、`continue`、巢狀迴圈、步進與同一呼叫位置傳入不同均線來源。v3／v4 另有 237,593 次比對使用對應公式的 v5 紀錄。剩餘 2,475 次為 v3 三元運算逐棒計算雙分支的規格測試，其中 2,376 次與 v5 的單分支結果不同。v3 策略顯式套用 v5 對照圖的初始資金。[原始腳本與 Pine Logs](https://github.com/be-thomas/OpenPineScript/tree/a796015632c9b1120fe55f285616adbb924f754e/conformance/v5/golden) · [TradingView v4 語意變更](https://www.tradingview.com/pine-script-docs/v4/release-notes/)

2026 年 11 月 23 日在 TradingView 網頁執行 v1 到 v4 及省略版本宣告的五支腳本。五份匯出使用相同的 1,261 根台積電日 K。本站重播原始碼，逐棒核對 244,634 個輸出，包含 48,890 個缺值位置，最大絕對誤差小於 0.00000000003。省略版本的匯出與顯式 v1 相同。v1、v2 的 `offset()` 因此補入清單。測試涵蓋來源暖機及中途缺值。

同日另以 TradingView 的全部月 K 匯出驗證資料集起點。六支顯式宣告 v1 到 v6 的原始腳本，均從 1994 年 9 月 1 日的第一根台積電月 K 開始，使用相同的 387 根 OHLCV 與時間戳。87,462 個逐棒輸出全部相符，包含 12,380 個缺值位置。極值測試涵蓋預設來源、指定來源、長度 1、同值與序列長度，並核對第一個有效值。最後一根月 K 是匯出當下的快照，即時更新、收棒與重載另待逐棒驗證。[歷史序列的執行規格](https://www.tradingview.com/pine-script-docs/language/execution-model/#time-series)

v1、v2、v3 的 `highest()` 接受固定輸入的案例，拒絕已知為序列的長度。v4 到 v6 以每棒變動的長度執行四種極值函式。v1 的 `offset()` 拒絕已知為序列的位移。v1、v4 的 `offset(..., 0)` 在索引 0 回報執行錯誤。報告保留六則 TradingView 原生診斷、原始碼與本站的錯誤階段。較複雜的作用域型別推導與其他舊版位移診斷仍待直接核對。[v4 動態長度更新](https://www.tradingview.com/blog/en/pine-functions-support-dynamic-length-arguments-20554/)

TradingView 網頁匯出的 14 份數值對照使用台積電 387 根月 K 和 Binance BTCUSDT 33 根五分 K。Pine v1 到 v6 原始碼逐棒比對 114,984 個值，含 13,085 個缺值，全部相符。匯出檔保留行情與測試腳本欄位，索引保存完整匯出的雜湊。v4 到 v6 的 `math.pi`、`math.e`、`math.phi`、`math.rphi` 逐值一致。v5 和 v6 的固定種子案例另核對輸入種子、負種子、超過 32 位元的種子，以及函式分支每次實際呼叫時的有效位數。無種子亂數與即時重新計算仍待原生對照。[台積電原始腳本及匯出](../testdata/pine-tv-tsmc-numeric-20261124.json) · [數值界線原始腳本及匯出](../testdata/pine-tv-binance-numeric-limits-20261124.json)

實測確認 `plot()` 在絕對值達 `1e100` 時留白。有限的大數仍可用於後續運算，例如縮放 `pow(-85, 85)` 後可正常顯示。已核對的乘法、除法、指數及對數運算，若遇除零、溢位或 `log(0)` 會產生 `na`。舊版比較保留 `na`，v5、v6 的浮點比較在差值恰為 `1e-10` 時視為相等。原生診斷另證實 v1 到 v3 的 `min()`、`max()` 只接受兩個參數，v5、v6 的除數若為零常量或 `math.round()` 的精度為負常量，會在編譯階段報錯。[逐棒報告](../reports/pine-language-parity.json) · [v4 數學常數發布紀錄](https://www.tradingview.com/pine-script-docs/en/v4/Release_notes.html/)

這批修正讓舊版 `sma()`、`sum()`、`stdev()`、`variance()` 以最近指定根數的非缺值樣本計算。`vwma()` 仍用各自的窗口計算加權來源與成交量。`wma()` 到指定數量的有效輸入才開始輸出，缺值棒沿用前值計入下一根的權重，自身輸出 `na`。最高與最低值用實際 K 棒距離回傳位置，同值選最近一筆。`cum()` 在缺值棒回傳 `na`，下次有效值續加。三種交叉都跳過缺值配對，`cross()` 經過等值時保留前次非相等的方向，`crossover()` 和 `crossunder()` 可從等值起算。同一份行情中 v3 與 v4 的三元 SMA 有 1,162 棒不同，三元 EMA 有 790 棒不同，兩個 `iff()` 序列相同。[舊版 offset 與 iff 說明](https://www.tradingview.com/pine-script-docs/migration-guides/to-pine-version-5/#removed-iff-and-offset)

數值 `for` 從 v2 起可用。顯式宣告 v1 或省略版本的兩支腳本，在 TradingView 網頁和本站均拒絕編譯。每根棒的每次迴圈執行上限為 500 毫秒，外層會計入同一資料集內的巢狀迴圈。次級資料集按自己的 K 棒計時。等待本站資料回覆受整次執行的時限約束。重複的 `timestamp()` 參數會在同一執行環境重用計算結果。v5、v6 的日期字串未指定時區時使用 UTC，數字日期分量仍預設使用商品交易所時區。時區解析已用本站固定輸入驗證，其他日期格式、夏令時間邊界和實際即時棒仍待逐棒比對。[迴圈版本](https://www.tradingview.com/pine-script-docs/v3/language/expressions-declarations-and-statements/#for-statement) · [迴圈時限](https://www.tradingview.com/pine-script-docs/writing/limitations/#loop-execution) · [v5 時間戳規格](https://www.tradingview.com/pine-script-docs/v5/concepts/time/#timestamp)

2026 年 11 月 25 日在台積電圖表執行 Pine v2 至 v6 的數值 `for` 腳本。v2 至 v5 在進入迴圈時固定起點、終點及步長。v6 用首次終點決定方向，再於第一次測試與後續迭代重算終點。步長在這些重算期間維持固定。含 `var` 的終點函式在同一呼叫位置保留計數，升冪與降冪的兩個呼叫位置各自延續。缺值終點可跳過迴圈。三版舊語法的負步長、v5 零步長與 v6 負步長均在索引 0 回報與原生相同的執行期訊息。[TradingView v6 迴圈邊界](https://www.tradingview.com/pine-script-docs/migration-guides/to-pine-version-6/#dynamic-for-loop-boundaries) · [原始碼、匯出與診斷](../testdata/pine-tv-taiwan-for-20261125.json)

九份原生匯出涵蓋日 K、15 分 K 及一小時 K。使用原生行情重播的 11,016 個繪圖與日誌值全部相符，修正前有 8,724 處差異。本站日 K 與 15 分 K 有 8,580 個同輸入值，亦全部相符。三組 v6 短案例另以兩種來源各核對 15 筆日誌，涵蓋缺值起點、缺值步長及終點函式狀態。v3 原稿呼叫 `int()` 的首則編譯診斷及行欄已對齊。一小時 K 仍缺窗口開頭的 12 根本站行情。跨股資料請求作為迴圈終點，已有歷史原生輸出對照。形成中的 K 棒仍待核對。[逐棒報告](../reports/pine-taiwan-for.json) · [重播指令](../scripts/pine-taiwan-for.cjs) · [跨股日週 K](#台股迴圈內的跨週期資料請求)

### 台股腳本的複合賦值

在 TradingView 的台積電日線與 60 分 K 執行 v4 至 v6 原稿，核對 `+=`、`-=`、`*=`、`/=`、`%=` 的分支、迴圈、前棒、正負數、缺值及零除數。60 分 K 腳本把有限的正值用 `*=` 乘到溢位，三個版本的 `na(結果)` 與 `結果 > close` 都回傳真。本站的 v5、v6 原先將第二個判斷算成假，分別影響 300 根原生小時棒。v1 至 v3 會拒絕這五種賦值語法，註解及字串可包含相同文字。另用省略版本、無空白與區塊內縮排的原稿核對錯誤位置。修正後，21 份編譯診斷的行、欄及訊息均相符。[六版腳本、原生匯出與診斷](../testdata/pine-tv-taiwan-assignments-20261127.json) · [修正前結果](../testdata/pine-site-taiwan-assignments-20261127-before.json.gz)

12 份匯出共核對 32,394 個原生量價重播欄位，以本站獨立行情另核對 14,259 個欄位，差異均為零。前者包含 942 個缺值，後者包含 297 個。本站配對完整開收棒時間及 OHLCV 的範圍為 300 根日 K 與 68 根小時 K。小時 K 另有 210 根欠缺本站行情、22 根量價有差異。需要前棒的欄位另核對兩份行情中緊鄰的上一棒。各版本使用重疊的交易日期，報告保留每版的逐欄樣本數與排除原因。[逐棒報告](../reports/pine-taiwan-assignments.json)

另在台積電已收盤的日 K 與 60 分 K 核對 v4 至 v6 的型別行為。整數變數經 `/=` 除以 2 後可以保留小數。傳入函式後仍保留該值，明確呼叫 `int()` 才會截斷。小時 K 的字串實驗顯示 `na("")` 為真。開收同價時，字串變數可經條件運算式取得缺值，與空字串相等，左右串接文字都保留另一側文字。v4 在函式參數寫 `int n` 時，編譯診斷也已核對。[腳本、原生圖表設定及匯出](../testdata/pine-tv-taiwan-assignments-20261127-typed.json)

24 份匯出包含 45,900 個逐棒欄位，使用本站可配對的 300 根日 K 與 68 根小時 K 另核對 22,236 個欄位。修正前各有 2,424 與 424 個差異，修正後皆相符。12 份最初含其他指標的匯出亦已保存，按欄位位置核對同一腳本的重複原生輸出。即時棒中 `var` 與 `varip` 的累加及回滾仍待驗證。[逐棒報告](../reports/pine-taiwan-typed-assignments.json) · [修正前報告](../testdata/pine-site-taiwan-assignments-20261127-typed-before.json.gz)

同一小時 K 圖表的 v1 至 v3 原稿，在用逐棒條件選擇兩個字串常值時收到編譯錯誤。本站原先讓 v1、v2 執行，也把 v3 的字串常值報成另一種型別。修正後三版訊息逐字相符。v1 指向第一行，v2 和 v3 指向第三行。v2 小時圖的錯誤提示僅提供訊息，編輯器位置取自另一次台積電日 K 重跑。[舊版原稿與兩種版面的原生診斷](../testdata/pine-tv-taiwan-assignments-20261127-legacy-strings.json)

### 台股集合迭代與迴圈初始化

2026 年 11 月 26 日在 TradingView 驗證版面原樣執行八支 Pine v5、v6 腳本。每支以 11 月 3 日至 20 日的 14 根台積電日 K 重播，開收棒時間及 OHLCV 均一致。462 筆逐棒日誌文字與順序全數相符，修正前有 293 筆差異。另保存 v1 至 v4 的 `while` 及 v4 `for…in` 原稿各自的第一則編譯診斷，五則訊息與行欄均相符。[原始碼、設定及原生匯出](../testdata/pine-tv-taiwan-iteration-20261126.json) · [修正前報告](../testdata/pine-site-taiwan-iteration-20261126-before.json) · [逐棒報告](../reports/pine-taiwan-iteration.json)

同一輪 `for…in` 會讀到已更新及新增的陣列元素和矩陣列。迴圈開始時選定的集合參照會保持到該輪結束。矩陣每輪提供當時該列的副本，修改副本不影響原矩陣。映射依插入順序走訪，會讀到後續鍵已更新的值。空集合跳過本體，回傳缺值。兩版的 `while` 也核對了元組回傳、`break`、`continue` 及 `:=` 重新賦值。[TradingView 迴圈手冊](https://www.tradingview.com/pine-script-docs/language/loops/) · [逐棒報告](../reports/pine-taiwan-iteration.json)

`var` 或 `varip` 直接以迴圈初始化時，會在首次求得回傳值後結束迴圈，包含實際回傳 `na` 的情況。`continue` 可以跳過前面的回傳式。沒有迭代或提前 `break` 而沒有回傳值時，後續 K 棒可再嘗試初始化。即時形成棒的重算與 `varip` 有本機回歸測試。即時同輸入、其他集合變更方式與更多型別組合仍待原生核對。[逐棒報告](../reports/pine-taiwan-iteration.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-iteration.cjs web/dist/pine-preview reports/pine-taiwan-iteration.json testdata/pine-site-taiwan-iteration-20261126-before.json
```

### 台股迴圈內的跨週期資料請求

2026 年 11 月 26 日在 TradingView 驗證版面原樣執行八支 v5、v6 指標。台積電日 K 請求同泰日 K、週 K，核對遞減迴圈的起點、終點、步長、呼叫次序，以及 `while` 與巢狀迴圈的持久變數初始化。11 月 13 日至 19 日另用台積電相同的一小時 K 核對 `request.security_lower_tf()` 的陣列迭代、索引、加權及 `varip` 初始化。使用本站相同行情的 174 筆逐棒結果全數相符，包含四筆缺值。[原始碼、圖表設定與原生匯出](../testdata/pine-tv-taiwan-loop-data-20261126.json) · [逐棒報告](../reports/pine-taiwan-loop-data.json)

同泰一小時 K 只有本站盤中採樣可供比較。11 月 17 日缺少 10:00 開始的一小時 K，其餘日期也有價量差異。跨股低週期樣本另有四日的台積電一小時 K 欄位不同。用 TradingView 匯出的行情重播，54 筆跨股低週期結果均相符。用本站行情重播仍有 26 筆輸出不同，54 筆保留待相同行情驗收。形成中的 K 棒仍待核對。[來源差異與兩種重播結果](../reports/pine-taiwan-loop-data.json)

從專案根目錄使用 `TEST_DATABASE_URL` 指定的測試資料庫產生行情回應，再執行重播。

```sh
go test ./internal/httpapi -run '^TestPineTaiwan(LowerTimeframeInputs|PeriodDailyInputs)$' -count=1 -v > tmp/pine-loop-data-api.log
node --experimental-strip-types scripts/pine-taiwan-loop-data.cjs web/dist/pine-preview reports/pine-taiwan-loop-data.json tmp/pine-loop-data-api.log
```

### 續行縮排與買賣方資料

2026 年 11 月 26 日在 TradingView 原樣執行 v5、v6 的續行腳本，以 11 根相同的台積電日 K 和三根暖機棒重播。圓括號與方括號中的函式參數、元組和歷史索引均對上原生結果。v5 兩種非法縮排案例的第一則診斷及行欄已對齊。v1、v4 同樣會拒絕原稿，診斷內容及欄位位置仍待核對。[原始碼與原生輸出](../testdata/pine-tv-taiwan-source-lines-20261126.json) · [Pine 換行規格](https://www.tradingview.com/pine-script-docs/language/script-structure/#line-wrapping)

同一批的 v6 腳本可使用 `aggressor_side`、`aggressor.buy` 與 `aggressor.sell`。台積電日 K 和同泰週 K 的 `aggressor_side` 均回傳 `na`，買方與賣方常數分別為 1 和 2。另用 25 根相同的台積電一小時 K，核對低週期陣列內的開棒時間、數量及缺值。四支指標合計 156 筆日誌值及 38 個繪圖點與 TradingView 相符。修正前 v6 直接讀取買賣方的原稿無法執行。v5 的首則診斷已對齊，同名自訂函式和函式庫別名也有回歸測試。逐筆資料的實際買賣方仍待取得可核對的來源。[TradingView 2026 年 11 月發布紀錄](https://www.tradingview.com/pine-script-docs/release-notes/#variables-for-aggressor-detection) · [修正前重播](../testdata/pine-site-taiwan-source-lines-20261126-before.json) · [逐棒報告](../reports/pine-taiwan-source-lines.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-source-lines.cjs web/dist/pine-preview reports/pine-taiwan-source-lines.json tmp/pine-loop-data-api.log testdata/pine-site-taiwan-source-lines-20261126-before.json
```

### 舊版事件排名與區域變數

2026 年 11 月 26 日在 TradingView「Pine 相容性驗證」版面執行 Pine v1 至 v4 原稿。以 11 月 3 至 20 日的 14 根台積電已收日 K 核對相同的開盤時間及開高低收。五支指標的 224 個繪圖值一致，包含 77 個缺值及各序列第一個有效值。案例涵蓋固定事件排名、v1 和 v2 的布林來源、v3 和 v4 的具名參數與函式續行，以及 v4 正負小數轉整數和同名數值變數。[原稿、圖表匯出與診斷](../testdata/pine-tv-taiwan-legacy-type-checks-20261126.json)

四版會在編譯時拒絕隨 K 棒變動的事件排名，並在執行時拒絕負數排名。v4 會依實際區域變數型別拒絕布林來源。五則編譯診斷的第一則訊息和行欄，以及四則執行診斷的訊息均已對齊。三支 v1 或 v2 原稿在 TradingView 顯示 `Internal server pine compilation error`，另一支 v1 具名參數原稿停在編譯狀態。報告保留兩份空白原生 CSV、原始碼和各案例狀態。四支原稿維持待驗證。[逐棒報告](../reports/pine-taiwan-legacy-type-checks.json) · [修正前重播](../testdata/pine-site-taiwan-legacy-type-checks-20261126-before.json)

```sh
go test ./internal/httpapi -run '^TestPineTaiwan(LowerTimeframeInputs|PeriodDailyInputs)$' -count=1 -v > tmp/pine-legacy-types-workspace.log
node --experimental-strip-types scripts/pine-taiwan-legacy-type-checks.cjs web/dist/pine-preview reports/pine-taiwan-legacy-type-checks.json tmp/pine-legacy-types-workspace.log testdata/pine-site-taiwan-legacy-type-checks-20261126-before.json
```

### 自訂函式傳入的事件排名

2026 年 11 月 26 日在同一 TradingView 版面原樣執行 Pine v1 至 v4。四版的同名自訂函式分別收到固定排名、輸入值與逐棒變動排名時，會依每次呼叫的實際引數判定。v4 另核對巢狀函式、函式回傳的序列、未呼叫的函式，以及忽略序列引數並回傳固定值的情形。v3 和 v4 也核對經自訂函式傳入布林來源的診斷。[原稿、圖表匯出與診斷](../testdata/pine-tv-taiwan-legacy-ranks-20261126.json) · [Pine v4 自訂函式規格](https://www.tradingview.com/pine-script-docs/v4/language/declaring-functions/)

五支指標用同一批 14 根台積電日 K、相同開盤時間與開高低收重播。含輸入參數的原稿使用預設值 1。126 個繪圖值相符，包含 42 個缺值。11 則原生編譯診斷的第一則訊息及行欄一致，修正前有 1 則一致。重跑兩支舊版具名參數原稿及兩支只指定 `occurrence` 的原稿，TradingView 都顯示 `Internal server pine compilation error`，四個案例維持待驗證。[逐棒報告](../reports/pine-taiwan-legacy-ranks.json) · [修正前重播](../testdata/pine-site-taiwan-legacy-ranks-20261126-before.json)

```sh
go test ./internal/httpapi -run '^TestPineTaiwan(LowerTimeframeInputs|PeriodDailyInputs)$' -count=1 -v > tmp/pine-legacy-ranks-workspace.log
node --experimental-strip-types scripts/pine-taiwan-legacy-ranks.cjs web/dist/pine-preview reports/pine-taiwan-legacy-ranks.json tmp/pine-legacy-ranks-workspace.log testdata/pine-site-taiwan-legacy-ranks-20261126-before.json
```

### 台股布林值與缺值

2026 年 11 月 25 日在 TradingView「Pine 相容性驗證」版面逐版執行布林腳本，涵蓋 v1 至 v6 和省略版本宣告。台積電日 K、15 分 K 證實舊版布林缺值的比較會保留 `na`，邏輯運算時會把缺值當作 `false`。v5 的 `and`、`or` 會執行兩側，v6 的巢狀條件會依需要執行。台積電 15 分 K 請求同泰一小時 K 時，`gaps_on` 的布林缺值在 v5 為 `na`，v6 為 `false`。九支 v6 無效原碼的編譯診斷、文字及位置與 TradingView 相符。[TradingView v6 移轉手冊](https://www.tradingview.com/pine-script-docs/migration-guides/to-pine-version-6/#types) · [原始碼、匯出與診斷](../testdata/pine-tv-taiwan-boolean-20261125.json)

v5 布林 `nz()` 的預設替代值為 `false`，直接比較與轉字串皆保留布林型別。原生案例中，讀取沒有 `else` 的數值 `if` 結果的 `[1]` 會沿用上次選中的值，v6 布林結果也有此現象。v5 布林結果在空分支仍為 `na`。另核對 v6 明寫 `else`、未引用歷史的布林分支，以及 `switch` 的回傳值。[原生分支案例](../testdata/pine-tv-taiwan-boolean-20261125-previous-v6.pine)

十八份原生匯出的 52,567 個值，以及本站同行情、時段和暖機範圍的 47,652 個值，逐棒結果一致，包含缺值位置。修正前分別有 5,738 和 5,050 處差異。報告保留本站與原生行情最早出現差異的 K 棒，以及 v4 最早一棒 `fixnan()` 缺少前置歷史時的輸出差異。其餘未核對的參數、週期和即時執行仍保留在發布清單。[逐棒報告](../reports/pine-taiwan-boolean.json) · [重播指令](../scripts/pine-taiwan-boolean.cjs)

將 `TEST_DATABASE_URL` 指向測試用 PostgreSQL。從專案根目錄保留分鐘行情 API 的測試輸出，就能用本機驗證版重跑同輸入案例。

```sh
mkdir -p tmp
go test ./internal/httpapi -run '^TestPineTaiwanLowerTimeframeInputs$' -count=1 -v > tmp/pine-taiwan-lower-timeframe-api.log
node --experimental-strip-types scripts/pine-taiwan-boolean.cjs web/dist/pine-preview tmp/pine-taiwan-boolean-replay.json tmp/pine-taiwan-lower-timeframe-api.log
```

### 台股趨勢、轉折與事件序列

2026 年 11 月 25 日在 TradingView 執行台積電 v1 至 v6 原始腳本。月 K 涵蓋六版，v4、v5 另有日 K，v6 涵蓋日、週、月 K 及六種分鐘 K。`rising()` 和 `falling()` 遇到含 `na` 的相鄰樣本會保留先前的連續計數。`pivothigh()` 和 `pivotlow()` 在指定棒距挑選候選點，再用非缺值樣本判定極值，同價時選較新的點。v5、v6 的條件分支使用該呼叫執行時留下的樣本，`barssince()` 也按該呼叫執行的次數計數。v3、v4 拒絕 `valuewhen()` 布林型來源時的首則編譯訊息已對齊，v4 同時對上原生行欄。[原始碼、匯出與診斷](../testdata/pine-tv-taiwan-trend-events-20261125.json)

在足夠前置歷史的已收棒範圍，180,990 個原生輸出值及使用本站同輸入的 79,065 個值全數相符。修正前分別有 2,727 和 1,299 個差異。報告保留無法核對的前置歷史、尚未收棒的週月 K、行情不同與本站缺少的 K 棒。其他參數、跨股呼叫與盤中重算仍待取得同輸入對照。[逐棒報告](../reports/pine-taiwan-trend-events.json) · [重播指令](../scripts/pine-taiwan-trend-events.cjs)

```sh
node --experimental-strip-types scripts/pine-taiwan-trend-events.cjs web/dist/pine-preview tmp/pine-taiwan-trend-events-replay.json
```

### 台股繪圖位移

2026 年 11 月 25 日在 TradingView 執行 Pine v1 至 v6 的台積電位移腳本。正值把線、字元與填色放到右側 K 棒位置，負值向左移動。v4 指標宣告週 K 且保留缺值時，先合併到台積電日 K，再按日 K 棒位移。v4、v5 的序列位移以最後一次計算值套用到全圖。v1 至 v3 和 v6 的四組序列位移原碼均在編譯時拒絕，v6 的診斷訊息、行號與欄位相符。[TradingView 繪圖位移](https://www.tradingview.com/pine-script-docs/visuals/plots/#offsets) · [v6 移轉規格](https://www.tradingview.com/pine-script-docs/migration-guides/to-pine-version-6/#no-series-offset-values) · [原始碼、匯出與診斷](../testdata/pine-tv-taiwan-plot-offset-20261125.json)

十七份匯出共核對 26,544 個原生圖層值，使用本站相同行情另核對 19,524 個值，兩者均無差異。v6 原生畫面在 11 月 24 日收盤後三個交易日畫出前移的曲線與字元，本站同樣在 11 月 27 日畫出末端的 2,255.24。本站用交易日曆推算時間座標，分析截止日後的價格資料無需載入。其他宣告週期、更多位移型別、缺少已確認日曆時的未來日期及即時重算仍待對照。原生圖像保存在本機 `.local/pine-evidence`。[逐棒報告](../reports/pine-taiwan-plot-offset.json) · [重播指令](../scripts/pine-taiwan-plot-offset.cjs)

```sh
node --experimental-strip-types scripts/pine-taiwan-plot-offset.cjs web/dist/pine-preview tmp/pine-taiwan-plot-offset-replay.json
```

### 台股線條、方框與標籤

2026 年 11 月 26 日在 TradingView 的「Pine 相容性驗證」版面，用台積電日 K 原樣執行八支 Pine v4 至 v6 原碼。線條案例核對棒序與時間定位、反向端點、內插與外推、垂直線取價及刪除後的缺值。方框與標籤案例核對移動座標、獨立複本、反向邊界和文字。v5、v6 另以 `chart.point` 建構與移動圖形，確認圖形保留傳入點的座標快照，之後改動點或其複本時各自獨立。[原始碼與原生匯出](../testdata/pine-tv-taiwan-drawings-20261126.json)

以同一批 297 根日 K 核對 45,738 個逐棒值，含 8,202 個缺值。v5、v6 的垂直線在測試的兩個位置取價都留白，修正前共出現 1,088 個差異。圖層固定在 11 月 20 日這根已收棒，以原生讀值核對本站送給圖表的座標，並檢查物件計數、定位模式與標籤文字，共 144 項相符。每份匯出末三根 K 棒超出共同資料範圍，其他主圖週期、即時物件更新及圖形外觀仍待核對。[逐棒值與圖層報告](../reports/pine-taiwan-drawings.json)

v4 的 `line.copy()`、`box.copy()`、`line.all`、`box.all` 四則拒編訊息及行列與原生相符。v6 對時間座標線條用位置引數呼叫 `line.get_price()` 時，重現原生 `RE10119` 的訊息、發生棒序及原始碼行號。[編譯與執行期診斷](../reports/pine-taiwan-drawings.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-drawings.cjs web/dist/pine-preview reports/pine-taiwan-drawings.json
```

### 台股線條取價與執行期診斷

2026 年 11 月 26 日用 TradingView 的「Pine 相容性驗證」版面原樣執行九支台積電日 K 腳本。兩支正向腳本逐棒核對 v4、v6 位置引數及具名引數、v6 物件方法與同名自訂方法，共 297 根共同日 K、3,267 個輸出全部相符。修正前，v6 合法的具名呼叫會觸發錯誤，造成該腳本的 2,079 個對照輸出未生成。[原始碼與原生匯出](../testdata/pine-tv-taiwan-runtime-locations-20261126.json)

七支診斷腳本在 11 月 18 日或 20 日，使用當根 K 棒的時間及開收盤價建立時間座標線條，再觸發相同的 `RE10119`。v5、v6 的訊息及行號、v6 巢狀案例的三層呼叫堆疊，以及 v4 原生省略行號的行為均相符。原生匯出證實共同 K 棒的 `bar_index` 相差固定 7,396 根，錯誤棒按時間戳核對。每份匯出末三根超出本站對照快照，仍待同輸入驗證。[逐棒值與診斷報告](../reports/pine-taiwan-runtime-locations.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-runtime-locations.cjs web/dist/pine-preview reports/pine-taiwan-runtime-locations.json
```

### 台股表格、局部清除與邊界診斷

2026 年 11 月 26 日在 TradingView 的「Pine 相容性驗證」版面，原樣執行 11 支 Pine v4 至 v6 腳本。所有表格更動以台積電 11 月 20 日的日 K 為準。v4 已核對可用的外框及邊框設定、單格與矩形清除。v5、v6 已核對橫向合併、具名方法和儲存格覆寫。v6 另核對部分重疊的合併、粗斜體標題，以及同位置建立新表後再刪除的表格數量。快照只保留對照窗格。[原始碼、圖表匯出與快照索引](../testdata/pine-tv-taiwan-tables-20261126.json)

六支有輸出的腳本以相同的 454 根日 K 重播，逐棒核對共同匯出範圍的 297 根，8,019 個值與 58 個可見欄位或表格狀態全部相符。修正前，兩支 v4 原碼因外框函式的版本判定錯誤，共少了 2,376 個輸出。v4 的 `table.merge_cells()` 拒編原因及行欄相符，v4 至 v6 四則越界診斷的錯誤碼、原文及發生的 K 棒也相符。[逐棒值、表格輸出及診斷](../reports/pine-taiwan-tables.json)

從個股頁套用同一份原始碼的瀏覽器測試，也核對了 v4 外框、邊框與標題底色。v6 重疊合併的案例在圖表上只繪製未被覆蓋的標題。[個股頁瀏覽器測試](tests/browser/pine-workspace.cjs)

匯出末三根日 K 超出本站同輸入快照。v4 單格清除案例的第二列超出原生窗格可見範圍。這些項目及其他主圖週期、即時重算待核對。[單格清除的原生快照](../testdata/pine-tv-taiwan-tables-20261126-v4-style-single.png)

```sh
node --experimental-strip-types scripts/pine-taiwan-tables.cjs web/dist/pine-preview reports/pine-taiwan-tables.json
```

### 台股 plot 計數與超額診斷

在 TradingView 的台積電日 K 原樣執行 43 支 Pine v1 至 v6 腳本。各版本在 64 個 `plot()` 計數時產生輸出，超過上限時回報包含總數的執行期錯誤 `RE10140`。v1 的省略版本宣告案例及 v2 至 v5 的 `plot(..., color=na)` 多占一個計數，v6 的同類案例只計主序列。v5 使用 `color(na)` 時也只計主序列。以常數條件選定顏色時，v4 至 v6 的受測案例均接受 64 個計數。v4 用每棒開收盤決定顏色時會多占一個計數。[原始碼、原生 CSV 與診斷](../testdata/pine-tv-taiwan-plot-budget-20261126.json) · [TradingView 的計數規格](https://www.tradingview.com/pine-script-docs/writing/limitations/#plot-limits)

v6 另核對輸入色值、依圖表週期改變的色值及每棒色值。先重新賦值再繪圖的受測案例多占一個計數，先繪圖的案例則維持原計數。函式以常數或收盤價為輸入時，回傳色值依實際情況計數。重複用於多個繪圖屬性的動態色值按各屬性計數。也核對隱藏的常數 `plot()`、背景與 K 棒上色、一般與漸層填色，以及指標和策略的 `alertcondition()`。[逐棒報告](../reports/pine-taiwan-plot-budget.json)

16 支有輸出的腳本各在 298 根相同的日 K 上重播，共 305,152 個值相符，27 則超額診斷的階段、錯誤碼與計數均相符。11 月 24 日的成交量有差異，11 月 25 日超出本站快照，兩棒都留在原生匯出。兩支 v4 色值賦值腳本的 `Incorrect hex color` 編譯診斷已修正。報告保存初次編輯器觀察、原生編譯診斷和新版引擎重播結果。[逐棒報告](../reports/pine-taiwan-plot-budget.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-plot-budget.cjs web/dist/pine-preview reports/pine-taiwan-plot-budget.json
```

### 舊版繪圖色值與水平線的編譯診斷

在 TradingView 的台積電日 K 原樣執行 70 支 Pine v2 至 v6 腳本。v3、v4 的受測案例若先把常數色值變數或其別名直接用於繪圖，再重新賦值，編譯時會回報各版的 `Incorrect hex color` 訊息。重播涵蓋十六進位常數、持久變數、運算式、輸入色值、初始 `na`、背景色與 K 棒色，以及 v2、v5、v6 的對照案例。[原生原始碼、診斷及匯出](../testdata/pine-tv-taiwan-legacy-colors-20261126.json)

v2 至 v4 的 `hline()` 已核對可變色值與各版型別訊息。v4 另核對色值別名、可變價格、序列價格、輸入參數及 `rm_0` 至 `rm_2` 的參數順序。20 支可執行腳本各用 298 根相同日 K 重播，6,854 個數值相符。50 則原生診斷全部相符，上一版僅對上其中一則。其餘參數組合、圖層樣式、商品與週期仍待核對。[逐棒報告](../reports/pine-taiwan-legacy-colors.json) · [TradingView v4 水平線手冊](https://www.tradingview.com/pine-script-docs/v4/annotations/price-levels-hline/)

```sh
node --experimental-strip-types scripts/pine-taiwan-legacy-colors.cjs web/dist/pine-preview reports/pine-taiwan-legacy-colors.json
```

### 台股繪圖樣式、價格座標與顯示位置

12 月 6 日用 16 份 v6 探針，在 TradingView 與本站個股頁以相同的台積電日 K（截至 12 月 4 日）和相同的可見 K 棒數截圖並排比對，範圍是十一種 `plot.style_*`、三種 `scale.*`、`display.all` 與 `display.price_scale`，以及主圖、副圖與繪圖座標。配色依使用者決定沿用本站主題，不列入比較。比對發現下列差異，均已修正：

- `plot.style_cross`：TradingView 的十字由五個 t × t 裝置像素的方塊組成，t = floor(linewidth × 裝置像素比)，臂長 3t。本站原本畫 1 像素的細線。
- `plot.style_circles`：直徑為 2 × max(2, t) + 1 個裝置像素，圓心對齊像素中心。
- `plot.style_columns`：柱子填滿每根 K 棒的間距，相鄰柱子之間只留 1 個裝置像素。本站原本只佔間距的 70%。
- `scale.left`、`scale.right`、`scale.none`：宣告了 `scale` 的疊加指標使用自己的座標，分別是左側一欄、右側附加一欄，或不顯示座標並填滿窗格。K 線維持原本的座標與高度。沒有宣告 `scale` 時與 K 線共用座標，和 TradingView 相同。獨立座標的刻度依指標的精確度加上千分位。
- 價格標籤：數值相近的標籤依數值上下錯開，每串以原本位置的平均值為中心，主圖價格標籤也一起排列；數值相同時，後畫的標籤在上。
- 座標數字：依使用者決定，只在進階分析的圖表採用 TradingView 的寫法。主圖座標、最新價與十字游標的價格加上千分位，小數位數依股價跳動單位，例如台積電跳動 5 元時顯示「2,600」，不再補成「2600.00」。宣告了 `precision` 的副圖依宣告的位數。圖例與資料視窗維持原格式。沒有宣告 `precision` 的副圖，TradingView 依數值的有效位數混用一位與兩位小數，例如「125.0」與「50.00」；本站維持兩位小數，這個差異列在索引的 axis-default 截圖。

本站在 WebGL2 與 Canvas 2D 兩種圖表後端各畫 17 張。十字與圓點的六種 linewidth，以及柱子在 30、85、200 根 K 棒下的像素量測，都與 TradingView 截圖相同。並排檢查的結論逐列記在檢查檔，綁定兩邊每張圖的 SHA-256 與本站建置；其中 17 列已通過。`display.pine_screener` 在圖表上兩邊都不顯示。Pine Screener 的欄位改由本站選股器與 TradingView 逐格比對。TradingView 截圖最上方印有帳號名稱的一行已裁掉。[探針與 TradingView 截圖](../testdata/pine-tv-taiwan-v6-looks-20261206.json) · [並排檢查結論](../testdata/pine-taiwan-v6-looks-20261206-verdicts.json) · [本站截圖與量測](../reports/pine-taiwan-v6-looks-legend.json)

重做本站截圖時，設定 `PINE_WEB_DIST`、`TEST_DATABASE_URL`、`PINE_QA_SCOPE=taiwan-v6-looks` 和 `PINE_LOOKS_RECEIPT=<輸出檔>`，執行 `go test -run '^TestPineWorkspaceBrowser$' ./internal/httpapi`。逐張看過後，再以 `node scripts/pine-look-review.mjs <輸出檔>` 保存。

### 台股動態配色與透明度

2026 年 11 月 26 日在 TradingView 台積電日 K 原樣執行 v4、v5、v6 的 19 支色彩與顯示腳本。每支保留 300 根原生量價與圖層匯出，以本站同一交易時段的 297 根歷史棒逐棒重播。90,288 個對照欄位和 891 個圖層顏色全數相符。修正前的 25,862 個差異，以及第一次修正後留下的 1,485 個差異，均已在同一批行情與參數上消除。三根缺少同一確認行情的最新日 K 保留在原生匯出。[原始碼與圖表匯出](../testdata/pine-tv-taiwan-color-series-20261126.json) · [逐棒報告](../reports/pine-taiwan-color-series.json)

三版的 `color.rgb()` 按原生的通道打包，涵蓋小數與兩種出界組合。v4 漸層改以已乘 Alpha 的色彩通道插值，核對無色端點、缺值、相同上下界及反向範圍。兩個 `color.new()` 引數都是常數時先取整數透明度，輸入與序列引數保留小數。v6 色碼比較核對大小寫與省略不透明 Alpha。v4 的 `plot()` 可使用 `display.none` 和 `display.all`，`display.data_window` 在相同行欄回報原生編譯診斷。[TradingView 色彩手冊](https://www.tradingview.com/pine-script-docs/visuals/colors/) · [修正前重播](../testdata/pine-site-taiwan-color-series-20261126-before.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-color-series.cjs web/dist/pine-preview reports/pine-taiwan-color-series.json testdata/pine-site-taiwan-color-series-20261126-before.json
```

### 台股色彩函式的引數與輸入值

同一日在 TradingView 以相同台積電日線設定原樣執行另外六支 v4 至 v6 腳本，51,678 個同輸入數值全部一致。修正前同一批資料有 27,321 個差異，包含 v4 對 `color.new(color=..., transp=...)` 命名引數的拒絕。函式測試包含常數、輸入和逐棒引數，並核對巢狀轉傳、區域常數、有狀態函式的透明度及兩次呼叫各自的計數。v4、v5 在直接比較兩個常數時保留色碼拼法。此次測試的逐棒色彩與函式內等值比較採用 RGBA 位元組，包含大小寫和不透明 Alpha 省略的情況。帶 `#` 的字串測試仍按字元比較。[六份原生匯出與原始碼](../testdata/pine-tv-taiwan-color-calls-20261126.json) · [逐棒報告](../reports/pine-taiwan-color-calls.json)

三版測試以逐棒比較掃描 256 個 Alpha 值，確認色彩輸入先換算成整數透明度，再轉回 Alpha。預設色碼 `#E6CF1920` 在執行時的 Alpha 為 33，`#1234567B` 為 122，`#12345666` 為 102。另將先前有編譯差異的 v6 原稿重新在 TradingView 執行。本站現在對 `log.info()` 內嘗試用 `str.tostring()` 格式化色彩輸入的原稿，回報相同的十則編譯診斷與行欄。其他引數組合、函式庫及即時更新仍待比對。[修正前報告](../testdata/pine-site-taiwan-color-calls-20261126-before.json) · [原生診斷原稿](../testdata/pine-tv-taiwan-color-calls-20261126-v6-log.pine) · [修正後報告](../reports/pine-taiwan-format-types.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-color-series.cjs web/dist/pine-preview reports/pine-taiwan-color-calls.json testdata/pine-site-taiwan-color-calls-20261126-before.json pine-tv-taiwan-color-calls-20261126.json
```

### 台股字串、價格格式與原生診斷

2026 年 11 月 26 日在 TradingView「Pine 相容性驗證」版面原樣執行 17 支 Pine v1 至 v6 原始碼。十支有輸出的腳本各使用 11 月 3 日至 20 日的 14 根台積電日 K，逐棒核對原生圖表或 Pine Logs。本站與原生的 602 個繪圖值及 1,960 個字串完全相符。修正前有 266 個值不同，兩支 v4 腳本在編譯時遭拒，共少了 350 個繪圖值。[原始碼、原生匯出與診斷](../testdata/pine-tv-taiwan-strings-20261126.json) · [逐棒報告](../reports/pine-taiwan-strings.json)

v1 至 v4 的 `tostring()` 已核對小數格式、千分位、百分比和負數捨入。v4 的 `tonumber()` 接受指數與數字前綴，會將 `1e3` 讀為 1000、`0x10` 讀為 0、`1.25f` 讀為 1.25。v5、v6 的 `str.tonumber()` 在指數與千分位案例回傳 `na`。v4 的 `str.format()` 貨幣格式與接近半分的捨入，以及 v5、v6 的日期時區、價量字串與具名引數也已比對。[TradingView 字串手冊](https://www.tradingview.com/pine-script-docs/concepts/strings/) · [v5 字串參數改名](https://www.tradingview.com/pine-script-docs/en/v5/migration_guides/To_Pine_version_5.html/#str-namespace-for-functions-that-manipulate-strings)

v5、v6 的 `str.trim()` 保留這批案例中的全形與不換行空格。`str.replace_all()` 把 `$&` 當字面替換，`str.replace()` 的空搜尋字串可在 UTF-16 位置插入。原生 CSV 將被分開的代理碼元寫成問號，重播按同一匯出格式比對。七則原生編譯或執行期診斷的原文、錯誤碼與已提供行欄均相符。四則執行錯誤也對上同一根日 K。其他正規表示式、未受測格式參數與即時更新仍待原生核對。[重播指令](../scripts/pine-taiwan-strings.cjs)

```sh
go test ./internal/httpapi -run '^TestPineTaiwan(LowerTimeframeInputs|PeriodDailyInputs)$' -count=1 -v > tmp/pine-taiwan-strings-api.log
node --experimental-strip-types scripts/pine-taiwan-strings.cjs web/dist/pine-preview tmp/pine-taiwan-strings-replay.json tmp/pine-taiwan-strings-api.log
```

### 台股複合型別格式化與 Pine Logs

2026 年 11 月 26 日在 TradingView「Pine 相容性驗證」版面原樣執行 Pine v5、v6 腳本。兩版各使用 11 月 3 日至 20 日的 14 根台積電日 K，開收棒時間及 OHLCV 均與本站歷史行情相同。本站重播的 364 筆逐棒日誌文字與順序全部相符，修正前有 84 處差異。案例涵蓋陣列與矩陣的逐元素數字格式、列舉標題、缺值、空集合、字串引號與大括號，以及 `str.format()` 中明寫的 UTC 日期和時間格式。`log.info()`、`log.warning()` 和 `log.error()` 的輸出均納入比對，原生 CSV 只提供時間與文字。[原始碼及原生匯出](../testdata/pine-tv-taiwan-format-types-20261126.json) · [修正前報告](../testdata/pine-site-taiwan-format-types-20261126-before.json) · [逐棒報告](../reports/pine-taiwan-format-types.json)

八支 v4 至 v6 原稿在編譯時被拒絕，已保存的 21 則原生診斷均與本站的文字、順序和行欄相符，包含先前 v6 色彩原稿的十則診斷。其他型別組合、日期格式與即時 K 棒仍待原生核對。[原生診斷及本站比對](../reports/pine-taiwan-format-types.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-format-types.cjs web/dist/pine-preview reports/pine-taiwan-format-types.json testdata/pine-site-taiwan-format-types-20261126-before.json
```

### 台股指標宣告週期

2026 年 11 月 26 日在 TradingView 原樣執行 15 支 Pine v4 至 v6 原始碼。台積電日 K 上宣告週 K 時，省略 `gaps` 與開啟等待週期收棒的原生結果一致。關閉時沿用上根已確認週 K。週 K 上宣告日 K 時，兩種設定均取該週最後一根日 K。正負位移都在合併後按主圖棒數移動。v4 的省略引數案例也核對了原生設定視窗，只有週期選項。[原始碼、設定與匯出](../testdata/pine-tv-taiwan-declaration-20261126.json)

以開收棒時間和 OHLCV 一致的 550 根台積電日、週 K 重播，38,958 個輸出逐棒相符，其中 16,776 個為 `na`。位移欄位有 30 處需要匯出視窗外或未核對的相鄰 K 棒，逐項留在報告。單獨指定 `resolution_gaps` 或 `timeframe_gaps` 的三支原碼現在都在編譯時拒絕，訊息及行欄與 TradingView 一致。即時更新及其他宣告週期仍待同輸入驗收。[逐棒比對報告](../reports/pine-taiwan-declaration.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-declaration.cjs web/dist/pine-preview tmp/pine-taiwan-declaration-replay.json
```

### 台股 RSI、隨機指標與波幅

2026 年 11 月 25 日在 TradingView 台積電日 K 與月 K 執行 Pine v1 至 v6 原碼。v1 至 v4 的 RSI 依第二引數分辨整數長度和比值，函式的每個呼叫也依傳入的型別選擇多載。RSI 前後兩筆輸入只要有一筆缺值，該棒便維持 `na`，原有漲跌平均保留。隨機指標的缺值測試核對延續上一個結果與零振幅的輸出位置。EMA、RMA 和 ATR 的首個有效值也有逐棒資料。[原始碼、匯出與診斷](../testdata/pine-tv-taiwan-oscillators-20261125.json) · [TradingView v5 RSI 多載移轉規格](https://www.tradingview.com/pine-script-docs/migration-guides/to-pine-version-5/#removed-an-rsi-overload)

二十一份有可比對數值的匯出共核對 71,956 個原生輸出，另用本站相同計算輸入核對 37,308 個值，差異均為零。v4 的未知引數和 v5、v6 的序列長度三項診斷，訊息、行號及欄位均相符。v1、v2 在兩份具名引數腳本回報原生伺服器錯誤，位置引數版本已取得並通過對照。伺服器錯誤記錄在匯出清單，完整 CSV 保存在本機 `.local/pine-evidence`。驗收資料保留原生欄位的數字與缺值，並以原始 CSV 雜湊追溯。

月 K 未收棒、本站缺少的早期月 K，以及日 K 七期 ATR 和 RSI 長度測試缺少的前置歷史，均留在報告的未比對範圍。其他參數、週 K、分鐘 K、跨商品與即時執行仍有待核對。[逐棒報告](../reports/pine-taiwan-oscillators.json) · [重播指令](../scripts/pine-taiwan-oscillators.cjs)

```sh
node --experimental-strip-types scripts/pine-taiwan-oscillators.cjs web/dist/pine-preview tmp/pine-taiwan-oscillators-replay.json
```

### 台股布林通道、肯特納通道、MACD 與條件元組

2026 年 11 月 25 日在 TradingView 台積電日 K 執行 Pine v1 至 v6 的 MACD 與 CCI 原碼。v4 至 v6 另核對布林通道、肯特納通道與帶寬，涵蓋日 K、月 K，v6 也有週 K 與十五分 K。布林通道保留最近指定數量的非缺值樣本，帶寬按百分比回傳。肯特納通道依設定取真實波幅或高低差，暖機過程會各自保留中線與上下軌的有效時間。中線為零時，兩種帶寬均回傳 `na`。CCI 的離差為零時回傳零。[原始碼、匯出與診斷](../testdata/pine-tv-taiwan-bands-20261125.json) · [舊版函式名稱對照](https://www.tradingview.com/pine-script-docs/migration-guides/to-pine-version-5/#all-variable-function-and-parameter-name-changes)

窄幅樣本把價格疊加在 100 萬的基準值上。原生匯出的總和、平方和、平均、母體變異數和樣本變異數支持補償求和及原生的運算順序。用同一腳本確認布林帶寬由上下軌相減後除以中線。v4 至 v6 的日 K 跨週期腳本也核對週 K 計算及 `gaps_on`、`gaps_off` 的落點。v4 的同類型元組分支可執行，混用函式回傳元組與字面元組的三項原生拒絕與本站診斷相符。

十九份匯出共逐棒核對 99,898 個原生輸出及 71,074 個本站同輸入值，均無差異。修正前有 10,559 個原生輸出差異及 10,407 個本站同輸入值差異，另有一份 v4 有效的字面元組原碼被拒絕。未收棒的週月資料、前置歷史不足的肯特納通道、行情或交易時段不同的區段，以及其餘商品和盤中案例，均待同輸入驗證。[逐棒報告](../reports/pine-taiwan-bands.json) · [重播指令](../scripts/pine-taiwan-bands.cjs)

```sh
node --experimental-strip-types scripts/pine-taiwan-bands.cjs web/dist/pine-preview tmp/pine-taiwan-bands-replay.json
```

### 台股樞軸價位與跨股週 K

在 TradingView 以 Pine v5、v6 原稿計算台積電日 K 的 Traditional、Classic、Fibonacci、Camarilla、DM 與 Woodie 樞軸。六種算法各核對陣列的 11 個位置，包含缺值。每次重設後比對固定價位，另比對五種支援隨行情更新的算法。32 根計算用 K 棒的時間、開高低收與成交量均與本站相同。v4 呼叫未提供的函式時，兩邊都指向第 3 行第 1 欄。v5 和 v6 對未知類型及 Woodie 的 `developing=true` 各回報相同的執行錯誤。[15 份原稿、10 份 CSV 及原生診斷](../testdata/pine-tv-taiwan-pivot-levels-20261126.json)

11 月 2 日是週一。當 `timeframe.change("1W")` 在日期條件右側第一次有機會執行時，v5 重設了樞軸，v6 則保留原週期。另以只在週二、週五執行的函式確認，週二會和上一次執行該呼叫的交易日比較。本站現在保留各呼叫位置的歷史，並保留樞軸陣列的計算精度。[修正前的逐欄差異](../testdata/pine-site-taiwan-pivot-levels-20261126-before.json.gz)

兩版另從台積電日 K 請求 00981A 週 K，在週線內算出按月重設的 Fibonacci 與 DM 樞軸。21 根已收週 K 與本站行情逐欄相同。排除前置資料不足及最後仍形成中的週 K 後，兩種合併方式在各版 70 個交易日共核對 8,680 個值，包含缺值。連同台積電日 K 的樞軸與週期測試，共 17,576 個數值及缺值位置逐一相等，修正前有 3,776 個差異。形成中週 K 的跨股結果仍待相同輸入驗收。[逐棒對照報告](../reports/pine-taiwan-pivot-levels.json)

### 台股圖表的尺寸常數與表格位置

台積電 300 根已收日 K 的開高低收、成交量及交易時段均與本站相符。在 TradingView 實際執行 v1 至 v6 的六份原稿，六種尺寸常數的字串值及欄名均對上。v1 至 v3 各有 27 個圓點，已逐一核對日期及標記參數。v4 至 v6 各核對九個表格位置和儲存格內容。六份原稿共 27,000 個逐棒值相符。[原稿、匯出與原生圖表截圖](../testdata/pine-tv-taiwan-panel-constants-20261126.json) · [逐棒報告](../reports/pine-taiwan-panel-constants.json)

在 v6 把表格的 `size.auto`、`size.tiny`、`size.small`、`size.normal`、`size.large`、`size.huge` 依次改為整數 14、8、10、14、20、36，TradingView 匯出的 220 × 320 像素表格區域完全相同。本站圖表整頁測試核對了這組字級與九個表格的排列。數字版原稿另有 5,100 個逐棒值相符。[原生 v6 子圖](../testdata/pine-tv-taiwan-panel-constants-20261126-numeric-v6.png)

v4、v5 的原生編譯器會拒絕將整數用作表格字級。修正前本站接受了十份應被拒絕的原稿，修正後十份的首則錯誤訊息與行欄均對上。測試涵蓋直接寫入數字、輸入參數及依行情變動的整數。[修正前的本站結果](../testdata/pine-site-taiwan-panel-constants-20261126-before.json) · [各版診斷及本站重播](../reports/pine-taiwan-panel-constants.json)

### 舊版 Pine 的台股週線資料合併

台積電日 K 上的 12 份原稿分別明示 v1、明示 v2 或省略版本。直接引用 `barmerge.gaps_off`、`barmerge.lookahead_on`，以及在 `security()` 請求 00981A 週 K 時傳入這兩個常數，均由 TradingView 在編譯階段拒絕。本站現已逐份核對未宣告名稱、診斷文字與行欄，編譯失敗時沒有讀取行情。這四個版本項目的通過代表本站重現了該版的拒編行為。[原稿及編譯器診斷](../testdata/pine-tv-taiwan-legacy-merge-options-20261126.json)

同一張圖上的 v3 原稿可執行四種 `gaps` 與 `lookahead` 組合。使用 21 根行情相符的已收週 K，從第 2 週起核對每個交易日的週線開盤時間、收盤價、成交量及主圖成交量。94 個交易日共 1,222 個值逐一相符，其中 444 個是缺值。最後一根形成中週 K 保留待驗證。[逐日比對報告](../reports/pine-taiwan-legacy-merge-options.json)

另以六份既有 TradingView 原稿覆核 v1、v2 的 `barmerge.gaps_on`、`barmerge.lookahead_off` 及 `lookahead=false`。直接傳入布林值時，兩版都指出 `lookahead` 是未知參數。六份原稿的錯誤文字與行欄現已逐一相符。[既有原稿與診斷](../testdata/pine-tv-legacy-calendar-20261124.json)

### SAR、DMI、Supertrend 與資金流

2026 年 11 月 25 日在 TradingView 驗證版面以台積電原始日 K、月 K、十五分 K 執行 Pine v1 至 v6。SAR 在條件式區塊要從首兩根 K 棒取得起算資料，跳過的 K 棒沿用最近一次執行時的高低價。DMI 的方向變動讀取上次呼叫的高低價，真實波幅讀取圖表前收。十五分 K 的零振幅案例另核對從未取得有效值與保留先前有效值這兩種狀態。

v4 至 v6 核對 Supertrend 首次倍率、條件式呼叫、暖機方向、初始非正倍率和長度的診斷。v1 至 v4 在本組運算式會將乘法放在非定值的取餘數之前，v5、v6 依括號運算。CMO 平盤回傳 `na`，MFI 的首筆資金流同時計入兩側，兩者各自核對缺值後的有效位置。v5、v6 另以台積電日 K 請求同泰週 K 的開收時間、OHLCV 和指標元組，並保留同泰的週 K 原生匯出以核對來源。

33 份匯出逐棒核對 106,730 個原生值和 67,315 個本站同輸入值，4 項執行診斷符合。修正前分別有 13,545 個原生差異和 9,853 個本站同輸入差異。未收棒的週月資料、本站未涵蓋的台積電早期月 K、同泰部分歷史還原行情和無法確認初始化資料的十五分 K 輸出仍待逐棒對照。[原始碼、匯出與診斷](../testdata/pine-tv-taiwan-direction-20261125.json) · [逐棒報告](../reports/pine-taiwan-direction.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-direction.cjs web/dist/pine-preview tmp/pine-taiwan-direction-replay.json
```

### 台股線性迴歸、相關係數與百分位

2026 年 11 月 25 日在 TradingView 驗證版面原樣執行 v1 至 v6 腳本，保存 00981A 和台積電的日 K、週 K、一小時 K 匯出。相關係數分別從兩個來源和乘積選取最近的有效值，因此缺值位置不同時，兩個平均值和乘積平均值可能取自不同的棒。重播保留原生的缺值、數值與零變異的表現。以台積電為例，其中一根棒的結果會通過正值比較，`na()` 同時為真，`nz()` 會回傳替代值。

線性迴歸核對缺值及正負位移。v1 至 v3 的三元條件會計算兩個分支，v4 跳過分支時，固定長度的 `linreg()` 依呼叫位置的棒序讀取窗口。百分位核對長度增減、相同值插入位置、缺值與百分比端點。v5、v6 另用台積電日 K 請求 00981A 週 K 函式元組，核對開收時間、量價、迴歸、相關係數、極值偏移、百分排名及中位數，涵蓋 `gaps_on` 和 `gaps_off`。

19 份原生匯出逐棒核對 133,428 個繪圖值，修正前的 4,668 處差異已歸零。改用本站日週 K 後，111,224 個輸入相同的值也全部相符。浮點比對使用報告共用的絕對誤差門檻 `1e-8` 加上 `64 × Number.EPSILON × |原生值|`，時間對齊與缺值位置逐筆核對。三份 00981A 一小時 K 使用 TradingView 原始量價重播，其本站量價仍待獨立核對。獨立比對另保留超出資料日期、暖機未對齊和成交量不同的欄位。這批匯出驗證所記錄的圖表快照，即時逐筆更新與其餘週期仍待驗收。[原始碼與匯出](../testdata/pine-tv-taiwan-series-windows-20261125.json) · [逐棒報告](../reports/pine-taiwan-series-windows.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-series-windows.cjs web/dist/pine-preview tmp/pine-taiwan-series-windows-replay.json
```

### 台股加權指標與排名

在 TradingView 的台積電日 K 驗證版面執行 Pine v1 至 v6 的 ALMA、COG、SWMA 與 TSI 原始碼。v4 至 v6 另核對 Williams %R，v6 核對 RCI。v4 的 ALMA 可用變動長度、具名 `series` 及 `floor` 取整。TSI 遇缺值後需要前後兩筆有效來源才能計算變動，分母為零時繪圖值留白。[原始碼與原生匯出](../testdata/pine-tv-taiwan-weighted-indicators-20261126.json)

v4 的條件式 COG 以有呼叫且來源有效的值計算分母，分子按圖表棒序沿用跳棒前的來源值。條件式 ALMA、SWMA 也核對了跳棒後的窗口。v6 RCI 在缺值棒沿用前一次結果，該棒的歷史位置保留既有內容。尚未寫入的位置以零起算，相同值並列平均排名。從台積電以 v4、v6 請求 00662 的日 K、週 K，核對來源收棒、成交量與加權指標，週 K 涵蓋一般合併和同時開啟 `gaps_on`、`lookahead_on`。

八份原生輸出在共同的 297 根主圖日 K 逐棒核對 75,735 個值，含 24,876 個缺值。修正前有 13,738 處差異，修正後在絕對誤差 `1e-8` 加相對浮點容差內全部相符，數值最大差約 `5e-11`。六則編譯診斷的訊息和位置相符，涵蓋 v2、v3 的 ALMA 序列長度、v3 的 `wpr()`、v5 的 `ta.rci()`，以及 v6 的引數名稱和型別。各匯出末三根主圖 K 超出本站相同輸入區間。其他主圖週期與即時更新仍待同輸入核對。[逐棒與編譯報告](../reports/pine-taiwan-weighted-indicators.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-weighted-indicators.cjs web/dist/pine-preview reports/pine-taiwan-weighted-indicators.json
```

### 台股一小時 K、分鐘陣列與非有限值

2026 年 11 月 25 日在 TradingView 驗證版面執行台積電和 00981A 的 v1 至 v6 一小時 K 腳本。v5、v6 核對一般時段的開收時間、尾棒縮短至 25 分鐘、`request.security_lower_tf()` 的陣列數量、首尾時間與量價。兩份獨立一分 K 日誌涵蓋 11 月 5 日至 25 日，組成一小時 K 後，與兩版陣列的 2,400 個欄位相符。最早一小時 K 的前值與三期運算使用先前的原生匯出暖機。[原始碼與原生匯出](../testdata/pine-tv-taiwan-hour-data-20261125.json)

平盤及低振幅的相關係數把絕對值不超過 `1e-10` 的共變異數視為零。負的變異數浮點殘差歸零，正的殘差保留。當兩個來源獨立略過缺值時，同一正殘差仍可能得到很大的有限值。v1 至 v4 的動態除以零保留正負無窮的比較結果，`na()` 將其視為缺值，`nz()` 回傳替代值，`fixnan()` 保留無窮值。七份補充匯出核對這些行為及數值符號。[逐棒報告](../reports/pine-taiwan-hour-data.json)

修正後共 21 份原生匯出的 168,560 個欄位相符，修正前有 10,325 處差異。本站唯讀快照由正常行情端點回放，兩個來源有相同輸入的 65,098 個欄位全部相符。台積電一小時 K 有 53 根的時間與 OHLCV 完全相同，其餘 22 根保留量價差異。一分 K 有 3,558 根完全相同，本站另有 17 根只出現在官方來源。00981A 的本站資料來自盤中採樣，74 根一小時 K 的時間對齊，其中 25 根成交量缺值，49 根成交量數值與 TradingView 不同，另有一根只有 TradingView 匯出有資料。尚未取得相同量價或盤中逐筆更新的範圍繼續待驗收。[本站快照](../testdata/pine-site-taiwan-hour-data-20261125.json.gz) · [逐棒報告](../reports/pine-taiwan-hour-data.json)

從專案根目錄使用 `TEST_DATABASE_URL` 指定的測試資料庫重播。

```sh
go test ./internal/httpapi -run '^TestPineTaiwanHourInputs$' -count=1 -v > tmp/pine-hour-api.log
node --experimental-strip-types scripts/pine-taiwan-hour-data.cjs web/dist/pine-preview tmp/pine-hour-api.log tmp/pine-hour-replay.json
```

### 台股陣列運算與切片

在 TradingView 的「Pine 相容性驗證」版面執行八支 Pine v4 至 v6 原始指標。台積電的 16 根未調整日 K 核對了陣列統計、建構預設值、缺值搜尋、切片、複本及歷史值。v4 保存資料視窗，v5、v6 保存 Pine Logs。兩版另核對 11 月 16 日至 18 日三根一小時 K 的一分 K 陣列。修正前 v4 的標準化案例無法編譯，切片案例有 160 個差異。修正後相同行情的 3,448 個欄位全數相符，包含 615 個缺值。[測試原始碼與 TradingView 紀錄](../testdata/pine-tv-taiwan-arrays-20261125.json) · [逐棒重播報告](../reports/pine-taiwan-arrays.json)

三個版本的浮點陣列標準化保留缺值位置，常數陣列的有效元素得到 1，預設變異數與共變異數使用母體分母。切片中的寫入、插入會更新原陣列，`array.copy()` 保留獨立內容。v1 至 v3 的 `array.new_float()` 及 v4 傳給 `array.variance()` 的額外 `biased` 參數都在編譯階段拒絕，兩站的診斷文字與位置存於報告。v4 不等長共變異數的原生診斷、其他型別與即時切片更新仍待驗收。[Pine v4 陣列規格](https://www.tradingview.com/pine-script-docs/v4/essential/arrays/) · [原生編譯診斷](../testdata/pine-tv-taiwan-arrays-20261125.json)

一分 K 輸入逐筆核對後，台積電有 5 筆收盤價差異。00981A 有 9 筆分鐘時間差異，部分收盤價不同。兩版各保留 35 個受影響的輸出欄位待比對。[分 K 輸入差異與逐棒報告](../reports/pine-taiwan-arrays.json)

從專案根目錄使用 `TEST_DATABASE_URL` 指定的測試資料庫產生行情回應，再執行重播。

```sh
go test ./internal/httpapi -run '^TestPineTaiwan(HourInputs|LowerTimeframeInputs|PeriodDailyInputs)$' -count=1 -v > tmp/pine-array-api.log
node --experimental-strip-types scripts/pine-taiwan-arrays.cjs web/dist/pine-preview tmp/pine-array-replay.json tmp/pine-array-api.log
```

### 台股矩陣、映射與跨股週 K

在 TradingView 的「Pine 相容性驗證」版面用台積電未調整日 K 執行 14 支 v5、v6 指標，保存 11 月 3 日至 24 日的 Pine Logs。另核對 11 月 2 日的歷史映射暖機棒。修正前有 594 處欄位差異。修正後 5,138 個同輸入欄位全數相符，包含 96 個缺值。[原始碼與原生日誌](../testdata/pine-tv-taiwan-collections-20261125.json) · [逐棒重播報告](../reports/pine-taiwan-collections.json)

矩陣案例核對整數初始缺值、列欄修改、切片、複本、重排、矩陣乘法與統計。二至四階特徵分解同時比對值、向量位置和方向，涵蓋重根、複數共軛對、負特徵值與非對稱三角矩陣。廣義逆改用奇異值分解，退化長方形與方形矩陣的結果都相符。映射保留宣告的純量型別，浮點映射的值為整數時，轉成陣列再串接仍輸出小數格式。這批也核對了映射插入次序、歷史值、複本及共享的物件欄位。直接對函式回傳的物件欄位指派時，兩版的拒編文字與第 50 行第 1 欄相符。[矩陣規格](https://www.tradingview.com/pine-script-docs/language/matrices/) · [映射規格](https://www.tradingview.com/pine-script-docs/language/maps/) · [逐棒結果與診斷](../reports/pine-taiwan-collections.json)

兩版另從台積電日圖請求同泰未調整週 K，使用 `gaps_off` 與 `lookahead_off` 回傳含矩陣和映射的元組。四根來源週 K 的開收棒時間及 OHLCV 均與本站行情相符，兩版各核對 432 個欄位，包含合併結果和複本更新。其他合併設定、不同非對稱矩陣、數值邊界與即時更新仍待驗收。[跨週期資料請求規格](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/) · [同泰來源 K 棒與原生輸出](../reports/pine-taiwan-collections.json)

從專案根目錄使用 `TEST_DATABASE_URL` 指定的測試資料庫產生行情回應，再執行重播。

```sh
go test ./internal/httpapi -run '^TestPineTaiwan(LowerTimeframeInputs|PeriodDailyInputs)$' -count=1 -v > tmp/pine-collection-api.log
node --experimental-strip-types scripts/pine-taiwan-collections.cjs web/dist/pine-preview tmp/pine-collection-replay.json tmp/pine-collection-api.log
```

### 台股 VWAP、錨點與跨週期請求

在 TradingView 的「Pine 相容性驗證」版面執行 15 支 Pine v1 至 v6 原始指標，包含省略版本宣告的 v1 腳本。用本站台積電未調整的 16 根日 K、15 根一小時 K 和前一交易日的五根暖機棒重播。修正後 2,593 個欄位全數相符，包含 344 個缺值。另核對九個拒編案例的階段、訊息及位置。[原始碼、Pine Logs 與資料視窗](../testdata/pine-tv-taiwan-vwap-20261125.json) · [逐棒重播報告](../reports/pine-taiwan-vwap.json)

直接引用 `vwap` 時使用 HLC3。v1 至 v4 的位置參數會採用傳入來源。原生 v1、v2 的 `vwap(x=...)` 以 HLC3 計算，v3、v4 會採用指定的 `x`。四版也核對 `vwap[1]` 及從一小時 K 請求日 VWAP 的預設對齊行為。v5、v6 核對日與週錨點、標準差帶、錨定期間缺值及條件呼叫。低週期請求會在一小時 K 上計算再按日分組。形成中的 K 棒仍待逐棒驗收。[具體比較與編譯診斷](../reports/pine-taiwan-vwap.json)

從專案根目錄使用 `TEST_DATABASE_URL` 指定的測試資料庫產生行情回應，再執行重播。

```sh
go test ./internal/httpapi -run '^TestPineTaiwan(HourInputs|LowerTimeframeInputs|PeriodDailyInputs)$' -count=1 -v > tmp/pine-vwap-api.log
node --experimental-strip-types scripts/pine-taiwan-vwap.cjs web/dist/pine-preview tmp/pine-vwap-replay.json tmp/pine-vwap-api.log
```

### 台股週月 K 的 VWMA 與成交量序列

在 TradingView 實跑八支 Pine v1 至 v6 指標。v5、v6 核對台積電 12 根週 K 和 11 根月 K，並從兩種圖表請求環球晶的月 K。舊版各核對台積電六根月 K。本站回放前逐根比對了 377 根歷史資料的開收棒時點、OHLCV，涵蓋暖機和請求來源。八支腳本的 2,008 次欄位比對全部相符。[原始碼及原生輸出](../testdata/pine-tv-taiwan-volume-periods-20261125.json) · [本站行情快照](../testdata/pine-site-taiwan-volume-periods-20261125.json.gz) · [逐棒報告](../reports/pine-taiwan-volume-periods.json)

v1 至 v3 的 `vwma()` 在期數跟著每棒變動時會拒編，本站已對齊三版的診斷訊息與位置。v4 至 v6 的有效腳本涵蓋變動期數及缺值來源。台積電週月 K 也核對固定 VWMA、VWAP 季錨點及標準差帶、MFI、III、WVAD、四種成交量序列的變化量，以及 NVI 與 PVI 的前後棒比值。環球晶請求使用 `gaps_off` 及 `lookahead_off`，核對月 K 的量價、對齊時點、VWAP、VWMA、OBV 變化量及 III。[詳細比對](../reports/pine-taiwan-volume-periods.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-volume-periods.cjs web/dist/pine-preview tmp/pine-volume-periods-replay.json
```

### 台股指標參數與跨週期重算

以台積電日 K 在 TradingView 的 Pine Editor 實跑 v5 和 v6。保存五組原生紀錄，涵蓋預設值、停用訊號、跨股與週月 K 切換，以及調整價格來源、日期、時段、均線、透明度、列舉與多行文字。兩版的預設輸出一致。v6 編輯後選擇的週期為 `1W`。切到 v5 原碼時，TradingView 保留了多數設定，週期回到 `M`。重播採用各次原生記錄實際使用的值。[原始碼與截取設定](../testdata/pine-tv-taiwan-inputs-20261125.json)

本站在「調整參數」選擇週 K 時會把 `1W` 傳入腳本，保留原始碼宣告的 `M` 預設值。日期與時間以台北時區顯示和換算。相同台股行情共逐根核對 557 根日、週、月 K，包含暖機資料。五組重播比對 2,340 個欄位，含 92 個缺值。各欄位的日誌值相符，圖上的訊號值取至原稿指定的十位小數也均與原生日誌一致。[逐棒報告](../reports/pine-taiwan-inputs.json) · [本站行情快照](../testdata/pine-site-taiwan-volume-periods-20261125.json.gz)

```sh
node --experimental-strip-types scripts/pine-taiwan-inputs.cjs web/dist/pine-preview tmp/pine-taiwan-inputs-replay.json
```

TradingView 的台積電日 K 也原樣執行了 v1 至 v4 腳本。保存預設值、切換至最高價、週 K、商品、時段及均線的輸出，另有 v1 停用訊號及 v1、v2 的十月補充樣本。修正後，舊版 `input()` 以正確的類型顯示參數，`security()` 會在請求商品與週期的行情上計算選定來源。用環球晶月 K 和台積電週 K 核對 v1、v2 的預設前瞻合併及 v3、v4 的預設收棒合併。[原始碼、設定及資料視窗紀錄](../testdata/pine-tv-taiwan-legacy-params-20261125.json)

11 組案例使用相同輸入比對 114 根 K 棒及 1,710 個欄位，含 72 個缺值。修正前的 450 處差異已消除。本站數值按原稿指定的十位小數顯示，與 TradingView 資料視窗逐項相符。TradingView 的 v1、v2 在 11 月各有 8 根日 K 讀到擷取當時仍在形成的環球晶月 K，與本站快照時間不同。這 16 根保留原生紀錄並列為待驗證。另保留 v4 載入期間的 4 根暫時空白畫面，以及載入後同日的正式輸出。[逐棒報告](../reports/pine-taiwan-legacy-params.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-legacy-params.cjs web/dist/pine-preview tmp/pine-taiwan-legacy-params-replay.json
```

### 台股資料請求中的變數與函式

2026 年 11 月 25 日在 TradingView 的台積電日 K 原樣執行 Pine v1 至 v6。樣本使用一般交易時段、台北時區及未做股利調整的行情。含輸入來源、成交量條件、三期均線、`[1]` 和自訂函式的表達式，分別在台積電日 K、週 K 及環球晶月 K 計算。本站 v1 至 v4 現在會在請求的資料上重算所引用的前置宣告和函式，沿用使用者選擇的參數與各版本的合併規則。v4 另核對 `expression=` 命名引數及函式內重新賦值的歷史序列。[TradingView 變數資料請求規格](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#declared-variables) · [原始碼與 Data Window 紀錄](../testdata/pine-tv-taiwan-request-expressions-20261125.json)

七組案例在相同行情上比對了 77 根 K 棒的 1,540 個欄位，修正前的 375 處差異已消除。v2 至 v4 直接傳入可變變數的三份編譯診斷也相符，包含行欄與原生錯誤文字。這些寫法在即時棒的行為仍需分版本取得相同輸入核對。[逐棒與編譯診斷報告](../reports/pine-taiwan-request-expressions.json) · [舊版可變變數規格](https://www.tradingview.com/pine-script-docs/migration-guides/to-pine-version-3/#resolving-a-problem-with-a-mutable-variable-in-a-security-expression)

```sh
node --experimental-strip-types scripts/pine-taiwan-request-expressions.cjs web/dist/pine-preview tmp/pine-taiwan-request-expressions-replay.json
```

### 台股巢狀跨股跨週期請求

2026 年 11 月 25 日在 TradingView 驗證版面執行 Pine v1 至 v6 原碼，保留台積電 10 月 13 日至 30 日的日 K 資料視窗。主圖使用一般交易時段、台北時區及未做股利調整的行情。外層請求取環球晶月 K，內層測試包含台積電日、週、月 K，以及動態模式繼承的環球晶月 K。v5 額外啟用動態請求，v6 額外關閉動態請求。[原始碼、設定與兩份原生紀錄](../testdata/pine-tv-taiwan-nested-expressions-20261125.json)

v1 至 v4 的內層請求現在能在同一執行環境取得自己的行情。內層的空字串和用於選擇商品與週期的主圖識別字都在主圖解析。外層表達式的開盤價取環球晶。前置日 K 變數會重算後合併到月 K，因此 `bound[1]` 讀到前一根月 K 的採樣值。原先直接或經函式執行的內層請求有 192 處空值差異，四組舊版補充案例也曾誤讀環球晶日 K。十三組同輸入重播共 156 筆逐棒紀錄，1,872 個欄位全部一致。其餘合併組合及即時 K 棒仍待同輸入驗收。[逐棒比對報告](../reports/pine-taiwan-nested-expressions.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-nested-expressions.cjs web/dist/pine-preview tmp/pine-taiwan-nested-expressions-replay.json
```

同日另以相同台積電日 K 視窗執行 v5、v6 的預設模式及各一份明確切換模式的原碼。從環球晶月 K 呼叫 `request.security_lower_tf()` 時，動態模式的空商品取環球晶日 K，固定模式取台積電日 K。明確指定台積電時，兩種模式都取台積電日 K。反向從環球晶日 K 陣列請求月開盤價也有原生對照。本站以各來源時間和 OHLCV 均核對過的行情逐棒重播，48 筆逐棒紀錄、8 筆完整陣列紀錄合計 2,376 個欄位一致，涵蓋陣列元素、長度、前一陣列、直接與函式呼叫及顯式 `lookahead_on`。分鐘 K 的混合巢狀請求、資料缺口中的陣列對齊及即時更新仍待同輸入比對。[原碼與四份原生日誌](../testdata/pine-tv-taiwan-nested-ltf-20261125.json) · [逐棒比對報告](../reports/pine-taiwan-nested-ltf.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-nested-ltf.cjs web/dist/pine-preview tmp/pine-taiwan-nested-ltf-replay.json
```

11 月 25 日至 26 日另在 TradingView 實跑九支原始碼，驗證函式回傳商品與週期、跨函式傳參、歷史索引，以及動態模式按月份切換資料。主圖是未做股利調整的台積電日 K，樣本為 10 月 13 日至 30 日。固定請求的選擇函式使用主圖的商品、週期和全域變數。舊版對單日週期顯示 `D`，從 `timeframe.isdaily` 判斷日 K 時會辨識站內的 `1D` 輸入。v4 補充案例核對了全域別名、區域變數及命名引數；函式在價格運算式內讀到環球晶自己的商品資訊。九組原生資料在本站的 108 筆重播中共比對 1,500 個值，修正前的 408 處差異已消除。[原碼、圖表設定與原生資料](../testdata/pine-tv-taiwan-nested-arguments-20261126.json) · [逐棒比對報告](../reports/pine-taiwan-nested-arguments.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-nested-arguments.cjs web/dist/pine-preview tmp/pine-taiwan-nested-arguments-replay.json
```

11 月 26 日在 TradingView 實跑八支 v1 至 v6 原碼，核對台積電與 00662 的巢狀日 K、週 K 請求，涵蓋分割停牌與復牌。v1、v2 比對兩層的布林 `gaps` 引數與當時版本的預設合併行為。v3 至 v6 比對兩層 `gaps` 和 `lookahead` 的組合，v5、v6 各驗證固定和動態模式。[原始碼、圖表設定與原生匯出](../testdata/pine-tv-taiwan-nested-merges-20261126.json)

兩邊 1,096 根來源 K 棒的開收棒時間、OHLCV 全部一致。2025 年 8 月 29 日至 2026 年 11 月 20 日的 297 個主圖交易日，每支原碼逐棒重播。76,032 個值及缺值位置皆相同，其中 24,392 個值為 `na`。原生匯出的 11 月 23 日至 25 日仍留存，這三日涉及當時尚未收棒的來源週 K，保留待同輸入驗收。[逐棒比對報告](../reports/pine-taiwan-nested-merges.json)

```sh
node --experimental-strip-types scripts/pine-taiwan-nested-merges.cjs web/dist/pine-preview tmp/pine-taiwan-nested-merges-replay.json
```

### 台股缺值、補值與條件分支

2026 年 11 月 25 日在 TradingView 驗證版面，以一般交易時段和未做股利調整的 K 線，分別執行 00981A 日 K 與台積電一小時 K 指標。Pine v1 至 v6 的原始碼及輸出逐棒保存。v5、v6 也在台積電一小時 K 請求 00981A 日 K，核對 `request.security()` 元組的時間、價格、補值結果及兩種 `gaps` 設定。[原始碼與原生匯出](../testdata/pine-tv-taiwan-missing-series-20261125.json)

`fixnan()` 用同一呼叫上次收到的值填補 `na`，保留除以零得到的正負無窮值。v1 至 v3 的三元式會計算兩側，v4 至 v6 只計算選中的一側。各呼叫各自保存歷史，包括呼叫同一個使用者函式及在資料請求中計算。`na()` 和 `nz()` 仍依 Pine 規則將無窮值視為缺值，乘法保留無窮值運算結果的符號。另在 v4 至 v6 日 K 核對均線、總和、偏差、變異數、累計與極值的缺值位置和第一個有效值。

13 份原生匯出的 169,500 個欄位全部相符，修正前有 2,767 處差異。本站日 K 及一小時 K 用既有唯讀快照重播，15,528 個計算輸入相同的欄位全部相符。日 K 快照截至 11 月 24 日，一小時 K 自 11 月 5 日開始核對。缺少本站日 K、價格歷史有差異及即時形成中的 K 棒都保留待驗收。[逐棒報告](../reports/pine-taiwan-missing-series.json)

本站 v5、v6 回歸測試確認，收棒時若分支跳過 `fixnan()`，下一棒沿用該呼叫最後一次收棒確認的值。這個盤中情境仍需原生逐筆輸出才能列入驗收。

使用上一節產生的 `TestPineTaiwanHourInputs` 日誌重跑。

```sh
node --experimental-strip-types scripts/pine-taiwan-missing-series.cjs web/dist/pine-preview tmp/pine-hour-api.log tmp/pine-missing-series-replay.json
```

### 台股限價出場、移動停損與分批平倉

在 TradingView 驗證版面用 Pine v1 至 v6 執行 39 份策略原碼，逐棒重播相同的 16 根台積電日 K。依各版核對絕對和相對的停利、停損與移動停損啟動價。通過一個跳動點的限價驗證後，棒內成交採委託價，跳空已越過驗證價的成交採開盤價。Pine v4 至 v6 收盤出場也會檢查限價驗證，停損已達條件時可在提交當天收盤成交。

已有部位掛上移動停損時，如果當下價格到達啟動價，可以在下一根 K 棒跳空直接成交。移動停損改單保留未變的啟動條件，改變啟動價則重新啟動。分批平倉案例另比對停利與停損的成交順序、各筆數量及剩餘部位。這批原生成交表的時間精度為交易日。

5,973 個欄位逐棒相符，包含 173 筆已平倉及 19 筆仍持有部位的對照。修正前有 747 處差異。[原碼、圖表及逐筆成交索引](../testdata/pine-tv-taiwan-exits-20261125.json) · [逐棒報告](../reports/pine-taiwan-exits.json)

在測試資料庫執行 `TestPineTaiwanLowerTimeframeInputs` 和 `TestPineTaiwanPeriodDailyInputs`，再以包含兩項結果的日誌重跑。

```sh
node --experimental-strip-types scripts/pine-taiwan-exits.cjs web/dist/pine-preview tmp/pine-taiwan-exits-replay.json tmp/pine-taiwan-exit-inputs.log
```

### 台股分鐘 K 的進出場順序與時間

在 TradingView 驗證版面以台積電未還原 K 線執行 23 份策略原碼。Pine v1 至 v6 核對相同的 23 根一分 K。v6 另核對 5、10、15、30、60 分 K，包含跨日跳空和於 13:25 收棒的縮短末棒。用本站 API 的 129 根 K 棒重播，4,311 個欄位全數相符，涵蓋 77 筆平倉的進出場分鐘、價格、數量、持有棒數和損益。修正前有 235 處差異。[原碼、時間範圍及原生匯出](../testdata/pine-tv-taiwan-minute-exits-20261125.json) · [逐棒與逐筆報告](../reports/pine-taiwan-minute-exits.json)

舊版棒內成交後，附隨的停利、停損和移動停損從進場觸發點開始判斷價格。開盤到高、低價距離相同的一分 K 案例中，v1 至 v6 都先在低價執行多單停損、空單停利。v6 十分 K 的等距案例也先到低價觸發空單，再在反彈通過限價驗證後進場，並在同一棒停損。v3 的 `time_close` 在兩端都被拒絕編譯，診斷文字和欄位位置各自保存。

重新下載一分 K 後，匯出左端從 12:28 延至 12:00，前後逐筆成交檔相同。五分 K 和十分 K 的兩份原始變體會讀取第一個訊號的前一棒。11 月 17 日 10:35 的五分 K 開盤價及成交量有差異，11 月 13 日 12:50 的十分 K 成交量有差異，兩份匯出仍待同輸入驗收。即時形成中的 K 棒和 Bar Magnifier 的逐筆成交需要獨立對照。

```sh
node --experimental-strip-types scripts/pine-taiwan-minute-exits.cjs web/dist/pine-preview tmp/pine-taiwan-minute-exits-replay.json tmp/pine-taiwan-minute-exits-api.log
```

台股日、週、月 K 的 `1T` 請求涵蓋 13:30 的收盤撮合，以及延後至 13:33 時帶毫秒的成交。Pine 的 `time_close` 仍按圖表交易時段回傳 13:25。本站整頁測試中，台積電三筆成交的結果為 348.75，含 13:33:00.901 的延後成交，桌面與手機情境均通過。逐筆回歸測試也驗證同一時刻的不同成交與盤後排除。[證交所交易制度](https://www.twse.com.tw/zh/products/system/trading.html?hl=zh-TW) · [櫃買中心開收盤作業](https://www.tpex.org.tw/zh-tw/mainboard/trading/rules/opening-closing.html)

TradingView 網頁上 v5、v6 的 `1T` 腳本都在執行時回報 `RE10065`，指出逐筆週期需要 Expert 或更高方案。兩版的原生 `1T` 數值對照待驗收。[原始腳本與原生診斷](../testdata/pine-tv-taiwan-period-intrabars-20261125.json)

v5 的 `array.get`、`array.set`、`array.insert`、`array.remove` 拒絕負索引。v6 的原始日誌另有 2,500 根 K 棒的尾端取值與修改結果。v5、v6 的陣列增長會驗證 100,000 個元素上限，透過切片修改時也驗證父陣列。官方 v5 範例中的失效切片與 `na` 陣列會回報對應錯誤。[版本差異](https://www.tradingview.com/pine-script-docs/migration-guides/to-pine-version-6/#negative-indices-in-arrays) · [陣列錯誤規格](https://www.tradingview.com/pine-script-docs/v5/language/arrays/#error-handling)

兩支原始 v5 腳本都在第 10 根索引棒對三元素陣列讀取索引 5。以 v5 語言報告的行情重播，未使用讀取的腳本在 16 根五分 K 繪出收價。使用讀取結果的腳本在前 10 根輸出零，加入索引棒 10 便回報越界，與 TradingView 的錯誤位置一致。[原始腳本與 TradingView 畫面](https://github.com/be-thomas/OpenPineScript/tree/a796015632c9b1120fe55f285616adbb924f754e/conformance/v5/parity/parse_errors)

v5、v6 編譯器在語法及作用域檢查之後，會移除可確認未參與輸出的運算、唯讀查詢與控制流程。跨週期計算沿用移除後的程式。繪圖、警報、集合修改及無法確認影響的呼叫仍會執行。官方 v5 未使用迴圈的原碼重播保留了輸入設定中的 `Length`，並逐棒核對所顯示的收價。函式內的所有副作用和較舊版本的未使用程式碼仍待進一步對照。[TradingView 的編譯器最佳化規格](https://www.tradingview.com/pine-script-docs/v5/writing/profiling-and-optimization/#insignificant-unused-and-redundant-code)

原始 v5 矩陣探針在四根週 K 各輸出七個值，核對 `matrix.submatrix()` 省略端點的結果尺寸，以及 `matrix.concat()` 串接後回傳原本的第一個矩陣。矩陣內容全由腳本內固定值建立。克拉瑪法則的官方原始範例在 96 根合成日 K 上核對文件所列的三個解。官方 v5 範例另檢查不存在的矩陣、列欄數量不合、元素超額、無效切片及矩陣乘法、加法與行列式的參數限制。其他型別與組合仍待同版輸出。[矩陣計算](https://www.tradingview.com/pine-script-docs/v5/language/matrices/#matrix-calculations) · [矩陣錯誤規格](https://www.tradingview.com/pine-script-docs/v5/language/matrices/#error-handling)

v6 保證金報告用匯出原碼與 8,127 根 BTCUSDT 分鐘 K 核對 218 筆平倉、其中 20 筆強制平倉，以及 1,849 個有效強制平倉價。每次成交的百分比手續費按十位有效數字計入損益，再分配給同次交易的各筆部位。報告另逐棒核對 8,126 次淨利變動，容差為 0.0000000003 個帳戶幣別單位。[原始策略與 Pine Logs](https://github.com/be-thomas/OpenPineScript/tree/a796015632c9b1120fe55f285616adbb924f754e/conformance/v6/golden)

v6 的 `strategy.commission.percent` 已逐筆核對 218 筆手續費及損益。部分強制平倉後的剩餘部位，按原始進場手續費及本次平倉數量占原始數量的比例重新計算進場費用，再取十位有效數字。原始匯出含 12 筆這類剩餘部位。手續費及逐筆損益的最大絕對差均約為 0.0000000001 USDT。[百分比手續費規格](https://www.tradingview.com/support/solutions/43000628599-strategy-properties/)

2026 年 11 月 25 日在 TradingView 執行十支 Pine v5、v6 原始策略，以本站台積電 11 月 3 日至 24 日相同的 16 根未還原日 K 重播。十份 Pine Logs 共 670 筆，逐棒與逐筆核對 6,406 個欄位及 93 筆平倉。修正前有 1,727 個差異，修正後全數相符。[原始碼、圖表設定與匯出索引](../testdata/pine-tv-taiwan-close-oca-20261125.json) · [逐棒報告](../reports/pine-taiwan-close-oca.json)

在已核對的日 K 案例中，收盤時依序處理市價、停損與已達驗證條件的限價委託。同類委託依觸發價距離及送單順序處理。開盤與收盤市價成交保留其餘 OCA 委託的狀態與數量，價格觸發成交會取消或減少同群組委託。多單與空單都以台積電的 5 元價位間距核對一個跳動點的限價驗證。尚未達驗證條件的委託仍可能受同組成交影響。同一 OCA 群組混用停損限價與其他委託、其他週期及即時設定待擴充原生對照。[TradingView OCA 規格](https://www.tradingview.com/pine-script-docs/concepts/strategies/#oca-groups)

2026 年 11 月 25 日在 TradingView 台積電圖表執行十二支 Pine v5、v6 停損限價原始策略。重播使用本站相同的台積電未還原行情，包括 11 月 3 日至 24 日的 16 根日 K，以及 11 月 16 日 10:20 至 10:48 的 29 根一分 K。十二份 Pine Logs 的 572 筆紀錄、繪圖及成交明細共 7,068 個檢查全數相符，涵蓋 100 筆平倉與 12 筆期末未平倉部位。修正前有 1,798 處差異。[原始碼、圖表設定與匯出索引](../testdata/pine-tv-taiwan-stop-limit-20261125.json) · [逐棒報告](../reports/pine-taiwan-stop-limit.json)

開啟 `process_orders_on_close` 時，收盤觸及停損價可啟動限價委託，並將觸發狀態保留到下一棒。已觸發的委託按限價順序及設定的跳動點數驗證。11 月 24 日台積電日 K 只有 2,230 元一個價位，驗證設為一個跳動點時，買進限價 2,235 元的委託以 2,230 元成交，限價 2,230 元的委託當天未成交。即時逐次更新、其他週期及成交後重算組合待驗收。[TradingView 停損限價規格](https://www.tradingview.com/pine-script-docs/concepts/strategies/#stop-and-stop-limit-orders)

另在同一版面執行十五支 Pine v1 至 v4 原始策略，其中一支省略版本宣告。每支都保存圖表和策略成交 CSV，取相同的 16 根台積電未還原日 K 重播。六個逐棒序列及 82 筆平倉、20 筆期末未平倉部位共 2,559 個檢查全數相符。修正前有 1,931 處差異。逐筆時間依日 K 成交匯出的交易日期核對。[原始碼、圖表設定與匯出索引](../testdata/pine-tv-taiwan-legacy-stop-limit-20261125.json) · [逐棒及逐筆報告](../reports/pine-taiwan-legacy-stop-limit.json)

舊版策略依 `when` 條件執行取消，停損限價先觸發再驗證限價。v4 核對了收盤和次棒處理，v1 至 v4 都核對了成交後重算。遇到 v1 至 v3 的 `process_orders_on_close` 命名參數，本站在編譯階段拒絕，與 TradingView 的三組拒編案例一致。v1 的診斷行號及 v3 的診斷全文仍有差異，舊版的其他週期、即時更新與其他回測設定也待核對。[TradingView 圖表匯出](https://www.tradingview.com/support/solutions/43000537255-how-to-export-chart-data/) · [TradingView 成交匯出](https://www.tradingview.com/support/solutions/43000613680-how-to-export-strategy-data/)

同一版面另執行 v6 的 `calc_on_every_history_tick=true`。TradingView 回報這項功能限 Premium 與 Ultimate 方案，未產生逐 tick 輸出。該案例保留原始碼與原生診斷，執行與逐棒驗收仍待完成。[原生診斷與原始碼](../testdata/pine-tv-taiwan-close-oca-20261125.json) · [TradingView 歷史 tick 規格](https://www.tradingview.com/pine-script-docs/concepts/strategies/#calc_on_every_history_tick)

v4 的 `true`、`false` 以九筆買賣方向與交易識別碼核對。v5 的這兩個常值另用收棒成交和次棒開盤成交的時間、價格核對。v5、v6 的 `strategy.long`、`strategy.short` 用各版原始策略的 `strategy.entry` 與 `strategy.order` 核對，包含反手與加減碼。v5 的平倉及取消指令接受舊式位置 `when`；v6 依規格移除此參數。[v5 遷移規格](https://www.tradingview.com/pine-script-docs/v5/migration-guides/to-pine-version-5/) · [v6 策略變更](https://www.tradingview.com/pine-script-docs/migration-guides/to-pine-version-6/)

### 台股策略風控與既有掛單

在 TradingView 驗證版面執行台積電 Pine v5、v6 的六種 `strategy.risk.*()` 規則，以本站 11 月 3 日至 24 日的 16 根未還原日 K，以及 11 月 16 日至 18 日的 15 根一小時 K 重播。11 月 24 日的日成交量使用本站日 K API 已核對的非鉅額成交數值。v4 另比對方向與部位上限策略的七條圖表序列。[TradingView 策略風控規格](https://www.tradingview.com/pine-script-docs/concepts/strategies/#risk-management) · [原始碼、設定與原生輸出](../testdata/pine-tv-taiwan-risk-20261125.json)

部位上限在送單時計算。兩張各四股的限價單從空手掛出並同時成交，保留各自的數量。v6 預設下單案例的 TradingView 策略屬性為權益的 8%，v5 對照組為固定八股。本站採用各次確認的設定重播，涵蓋省略 `qty`、傳入 `na`、加碼截量及反手。[TradingView 策略宣告與屬性](https://www.tradingview.com/pine-script-docs/language/declaration-statements/#default_qty_type-and-default_qty_value)

成交數達上限時，先處理同一價位已可成交的既有委託，再執行風控平倉。收盤成交觸發的筆數限制在次棒開盤平倉。這批逐筆紀錄也顯示，成交筆數、單日虧損、最大回撤與連續虧損觸發後，先前接受的某些限價單仍在相符價位成交。引擎在暫停期間攔下新的進出場委託，日內規則在下一交易日重設。舊版方向限制以反向 `strategy.entry()` 平掉允許方向的部位，`strategy.order()` 保有獨立下單效果。[原生輸出](../testdata/pine-tv-taiwan-risk-20261125.json)

22 份原生輸出的 10,475 個欄位全數相符，其中 v5、v6 核對 154 筆模擬平倉。修正前有 1,790 處差異。兩個拒編案例核對了 v6 區域作用域的風控指令，以及 v5 未宣告的 `currency.TWD`。本站與 TradingView 對後者都回報 `Undeclared identifier 'currency'`。[逐棒與逐筆報告](../reports/pine-taiwan-risk.json)

另在 TradingView 逐一執行 v1 至 v4 的 20 支原碼，從資料視窗與策略報告保存七條序列和交易明細。日 K 開高低收與先前的精確圖表匯出相符，縮寫成交量以該匯出及本站行情核對。20 份重播在 11 月 3 日至 24 日的 16 根日 K 上合計核對 3,180 個欄位，包含 72 筆已平倉和 8 筆未平倉紀錄。修正前有 1,400 處差異，重播全數相符。8 筆未平倉紀錄的損益與持有棒數在 TradingView 更新至 11 月 25 日，本站固定在 11 月 24 日，這兩欄保留待同截止日核對。[原碼與兩個原生視窗的紀錄](../testdata/pine-tv-taiwan-legacy-risk-20261125.json) · [舊版逐棒與逐筆報告](../reports/pine-taiwan-legacy-risk.json)

這批舊版單日虧損的成交與以當日開盤權益為基準的重播相符，兩次平倉均落在各自日 K 的最低價，次日可重新下單。最大回撤在實現虧損時觸發，早先接受的限價單在後續仍可成交。第二個實現虧損的交易日，已有的減倉單與風控委託在同一開盤價成交，這一例留下反向部位。成交後重算、即時更新、其他週期及舊版百分比門檻仍待原生對照。[舊版逐筆報告](../reports/pine-taiwan-legacy-risk.json)

從專案根目錄使用 `TEST_DATABASE_URL` 指定的測試資料庫產生行情回應，再重播原生案例。

```sh
go test ./internal/httpapi -run '^TestPineTaiwan(HourInputs|LowerTimeframeInputs|PeriodDailyInputs)$' -count=1 -v > tmp/pine-risk-api.log
node --experimental-strip-types scripts/pine-taiwan-risk.cjs web/dist/pine-preview tmp/pine-risk-replay.json tmp/pine-risk-api.log tmp/pine-risk-api.log
node --experimental-strip-types scripts/pine-taiwan-legacy-risk.cjs web/dist/pine-preview tmp/pine-legacy-risk-replay.json tmp/pine-risk-api.log
```

台積電 2025 年前三季的所得稅應付款、非控制權益與負債及權益總額共九個數值，可由本站保存的 FinMind 紀錄與 SEC 合併報表相互核對。這三個新欄位以申報受理時間作為可取得證據，半年報讀取半年期末餘額。資料集清單保留各版本的 Pine 匯出驗證。[台積電 SEC 第三季申報](https://www.sec.gov/Archives/edgar/data/1046179/000104617925000128/a2025q3consolidatedreport-.htm)

2026 年 11 月 24 日直接在 TradingView 網頁執行 Pine v4、v5、v6 的財報腳本，保存九份圖表與 Pine Logs 匯出。台積電、BTCUSDT 主圖合計提供 9,978 根 K 棒。以匯出的一小時財報變動重播 20 組欄位與期間、兩種 `gaps`，301,586 個值逐棒相符。3,546 個窗口初期數值缺少更早的資料點，另有四個精簡五分 K 窗口起點的 `gaps_on` 無法獨立重現。BTCUSDT 的一小時完整起點確認 `gaps_on` 可在第一棒讀取最新一期財報，引擎已修正四筆差異。

台積電這批 FQ、FY、TTM 已觀測來源值在會計期末最後交易日更新。網頁五分 K 與一小時 K 確認春、夏、秋的觀測落點為 12:00 台北時間，一小時 K 的十二月落點為 13:00。本站對已核對的欄位與期間採用這組歷史落點，並依分析截止日及申報時間限制可取得的資料。財報當日的即時發布行為還需同窗驗證。

台積電 2025 Q1 至 2026 Q3 的七份合併財報與 TradingView 匯出比對後，`PPE_TOTAL_NET` 計入使用權資產，七個單季和 2025 年全年均相符。2025 年前三季的營收、所得稅應付款、非控制權益、負債及權益總額另有 12 筆相符。本站映射台積電營業成本與總營業費用為負值。總營業費用加總同期間的營業成本和營業費用。50 筆申報源金額仍有差異，例如 2025 Q1 營業成本是本站 -345,858,588,000 元、TradingView -357,938,693,000 元。另有六筆本站半年資料在匯出為 `na`。發布清單保留這些差異。[TradingView 總營業費用定義](https://www.tradingview.com/support/solutions/43000553615-what-are-total-operating-expenses/) · [台積電 2025 Q1 合併財報](https://www.sec.gov/Archives/edgar/data/1046179/000104617925000059/tsmc2025q1consolidatdfinan.htm) · [台積電 2025 年合併財報](https://www.sec.gov/Archives/edgar/data/1046179/000104617926000024/a2025q4consolidatedreport-.htm) · [台積電 2026 Q3 合併財報](https://www.sec.gov/Archives/edgar/data/1046179/000104617926000801/a2026q3consolidatedreport-.htm)

台積電 2021 Q3 至 2026 Q3 的 21 份合併財報提供 63 筆營業、投資與籌資活動現金流，與站內 FinMind 紀錄的科目、期間與金額一致。整合測試核對 SEC 受理日前後的結果。TTM 可用上年度全年加本年累計、再減上年同期累計，所以缺少中間一季時仍可提供有完整申報證據的最近十二個月值。[台積電歷年合併財報](https://investor.tsmc.com/english/financial-reports) · [2026 Q3 原始申報](https://www.sec.gov/Archives/edgar/data/1046179/000104617926000801/a2026q3consolidatedreport-.htm)

2026 年 11 月 23 日從 TradingView 網頁下載兩份台積電日 K 及 Pine Logs，範圍為 2021 年 9 月 10 日至 2026 年 11 月 23 日，共 1,261 根。Pine v5 與 v6 實際匯出的圖表資料完全一致。本站引擎用匯出所觀測的同源現金流變動重播三欄各四種期間，交叉核對兩種 gaps，59,928 個值與 62 則日誌相符。600 個窗口開頭的補值早於首筆可驗證的來源點，保留待補。執行引擎在完成資料讀取後發布該次運算的日誌。

這三個台積電欄位的 FQ、FY、TTM 新值落在會計期末最後一根交易日 K，涵蓋期末逢週末與休市的案例。本站接口修正歷史落點，並保留申報可取得日期的限制。129 個具備本站申報來源的落點逐筆相符，金額各與 TradingView 匯出不同。2025 Q1 的營業現金流，Pine 匯出是 645,807,946,000 元，本站與 SEC 公開申報是 625,573,672,000 元。台積電的 FH 匯出在全段為 `na`，本站有已公布的半年輸入。資料來源口徑、FH 涵蓋和其他圖表週期仍待驗收。[2025 Q1 原始申報](https://www.sec.gov/Archives/edgar/data/1046179/000104617925000059/tsmc2025q1consolidatdfinan.htm) · [TradingView 財報資料來源](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#requestfinancial)

TradingView 網頁另匯出六份 Pine v4 至 v6 的公司事件參考資料。台積電日 K 與一小時 K 共重播 10,835 根棒，涵蓋台積電股利及跨商品請求的 0050 股利與分割。原始股利觀測取自一小時 K 的事件樣本。比較四種 `gaps`、`lookahead` 組合、同版繪圖值、逐棒日誌與行情時間，共 508,973 個欄位相符，包含 302,091 個缺值。窗口開始前的股利沿用匯出中已知的前值，該筆來源事件的日期不在對照範圍。[公司事件請求規格](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#requestdividends-requestsplits-and-requestearnings)

0050 的原生匯出在 2025 年 6 月 18 日顯示 4 比 1 分割。一小時圖在當天第一棒讀到分割，日 K 的 `lookahead_off` 到 6 月 19 日才取得。股利的日 K／一小時 K 沿用相同的生效時序。0050 在 2025 年 7 月 21 日的淨股利轉為缺值，`gaps_off` 隨事件停止沿用舊值。來源已明確標示缺值時，管理端可用 `missing: true` 匯入該筆股利或盈餘，仍按可取得時間及分析截止日篩選。[0050 分割公告](https://www.twse.com.tw/rwd/zh/announcement/announcement_detail?id=E7448C2030A711F0AC832D9568472C08&response=json)

在 TradingView 以 v4、v5、v6 執行原稿，保存 16 份日、週、月和分鐘 K 匯出。台積電圖表同時請求 0050 和台積電的稅前、稅後股利，以及 0050、00662 和 0056 的拆股分子、分母。在這些歷史週 K 與月 K 上，使用 `lookahead_off` 的事件落在下一根 K 棒。補取實際除息日後，原先待核對的 6 個月 K 開頭值均已重現。16 份匯出共 1,319,600 個欄位相符，包含 1,052,328 個缺值。[原始碼與匯出索引](../testdata/pine-tv-taiwan-corporate-calendar-20261124.json) · [逐棒報告](../reports/pine-taiwan-corporate-calendar.json)

用本站行情與事件資料核對的 290,656 個欄位中，0050、台積電的 72,664 個稅前股利欄位與 217,992 個拆股欄位均與 TradingView 相符，涵蓋 0056 的空序列。00662 的跨股請求在 2026 年 11 月 11 日停牌首日讀到 5 比 1，還原價於 11 月 17 日換發生效時套用。淨股利仍待取得本站獨立來源。[本站資料](../testdata/pine-site-taiwan-corporate-calendar-20261124.json.gz) · [富邦 00662 公告](https://www.twse.com.tw/zh/ETFortune/announcement?company=A00010&date=20260910&fund=00662&seq=1&type=other)

0050 在 2021 年 7 月 21 日除息。台積電月 K 上的 `gaps_on`、`lookahead_off` 請求在 8 月讀到稅前 0.349999994 元、稅後 0.0874999985 元。原生 v5、v6 把 `calc_bars_count` 設為 64 時，8 月是第一根，`time[1]` 為 `na`。v6 設為 63 時第一根是 9 月，仍讀到 7 月股利，而同月在未限制計算根數的腳本中為 `na`。交易日期取自 1,722 根原生日 K 和腳本輸出的最近除息日。[原稿與各次匯出](../testdata/pine-tv-taiwan-dividend-history-20261126.json)

另以 17 組日、週、月 K 原稿重播，上述原生事件輸入下 94,671 個欄位相符。以截至原生匯出日的本站行情與稅前股利輸入核對的 49,221 個欄位也相符。70 根月 K 的案例只有原生重播，本站快照起於 2021 年 8 月，該案例從 2 月開始。`ta.valuewhen` 所需的除息棒若早於快照，報告另記缺少前段歷史的筆數。v6 同一原稿的兩次匯出在重疊的 1,339 根日 K、354 根週 K 及 354 根月 K 上，行情與十個輸出欄均相符。[修正前結果](../testdata/pine-site-taiwan-dividend-history-20261126-before.json.gz) · [逐棒報告](../reports/pine-taiwan-corporate-calendar.json)

本站為台積電 2021 年 8 至 11 月補核 84 個交易日的成交量。證交所原始量扣除單一證券鉅額股數與股票組合中屬於台積電的股數後，84 根日 K 的開高低收量均與 TradingView 匯出相同，補上先前缺量的 65 天。例如 8 月 31 日須另扣股票組合中的 259,000 股，該日圖表成交量為 54,534,407 股。[證交所股票組合明細](https://www.twse.com.tw/rwd/zh/block/BFIAUU?sub=1&stockType=2&buyNo=1650D5001&date=20210831&response=json) · [證交所來源封存](../testdata/pine-official-twse-block-history-202108-202111.json.gz) · [本站價格 API 紀錄](../testdata/pine-site-taiwan-dividend-history-volume-api-20261126.json)

原有 1,440 個稅前股利差異都來自台積電三筆配息。以 2025 年 9 月 16 日為例，證交所除息表列 5.000017 元，本站配息政策與發行人公告均載明每股 5.00001754 元。在 TradingView 的 v4、v5、v6，腳本實際讀到 5.00001812 元。2026 年 3 月 17 日和 6 月 11 日兩筆公告均為 6.00003573 元，三版均讀到 6.00003576 元。股利 API 核對股票、除息日、公告日、現金組成及證交所金額後，依這三筆資料觀察到的精度提供 Pine 數值。2023、2024 年另有四筆事件的原生值與證交所截位相符，沿用各該日的金額。[發行人公告索引](../internal/httpapi/pine_dividend_revisions.json) · [台積電歷年每普通股配息](https://investor.tsmc.com/chinese/dividends)

2026 年 11 月 26 日在 TradingView 重跑三版日 K 原稿，同時匯出事件、沿用值、小數部分放大十億倍的結果、成交量與收棒時間。原先因缺少同日行情而未核對的三根日 K，已用本站更新至當日的價量與股利 API 回應重播。11 月 26 日證交所成交量 45,892,693 股扣除單一證券鉅額交易 1,442,948 股後，與 TradingView 的 44,449,745 股相同，該日股票組合無台積電。三版的 445 根日 K 涵蓋七個除息日，共 6,675 個欄位全部相符。[最近四個交易日的本站 API 回應](../testdata/pine-site-taiwan-dividend-history-20261123-to-26-api.json) · [當日證交所來源](../testdata/pine-official-twse-block-history-20261126.json.gz) · [原稿與圖表匯出](../testdata/pine-tv-taiwan-dividend-precision-20261126.json) · [本站股利 API 回應](../testdata/pine-site-taiwan-dividend-precision-api-20261126.json) · [逐棒報告](../reports/pine-taiwan-corporate-calendar.json)

v4 的 `time_close` 變數已用相同輸入核對日 K 與尾段縮短的一小時 K。v4 編譯器拒絕 `earnings.standardized` 與 `log.info`，兩項診斷皆有原生紀錄。

台積電 `earnings.actual` 接上 2024 年第一季至 2026 年第三季的 11 筆稀釋 EPS。金額取自台積電財報新聞稿，本站使用 SEC 受理時刻作為該來源的可取得時間。即時執行與分析截止日沿用此時刻。日 K 歷史 `lookahead_on` 依原生匯出對齊公告日交易棒。分鐘 K 歷史落點從 TradingView 網頁的台積電及全天交易的 BTCUSDT 圖表核對。兩份 Pine Logs 保存了各事件出現的 K 棒時間範圍。台積電 2026 年第一季的 22.08 元在 4 月 16 日 09:00 的歷史一分 K 出現。本站來源於當日 20:00:18 可取得，仍按該時刻執行即時回歸。[台積電 2026 Q1 盈餘新聞稿](https://www.sec.gov/Archives/edgar/data/1046179/000104617926000199/a1q26e_withguidancexfinal.htm) · [SEC 受理紀錄](https://www.sec.gov/Archives/edgar/data/1046179/000104617926000199/0001046179-26-000199-index.htm)

以九份 TradingView 原生匯出的 29,800 根 OHLCV 重播 `earnings.actual` 的四種合併設定。v4 到 v6 的日 K、一小時 K 與 v6 的 1、5、15 分鐘 K 共比較 119,200 個值，包含 59,466 個缺值，全部相符。修正前的 246 處差異集中在分鐘 K。六季的 `lookahead_on` 值對齊公告日縮短的一小時尾棒，`lookahead_off` 對齊下一交易日。原生即時公告仍待逐棒驗收。[原始腳本及匯出索引](../testdata/pine-tv-tsmc-earnings-clock-20261124.json) · [資料集逐棒報告](../reports/pine-dataset-syntax.json)

另以 15 份 TradingView 原生匯出逐棒核對跨股實際 EPS 的四種合併設定。歷史日 K、週 K、月 K 的 `lookahead_off` 在有報告日的資料集上從下一個圖表週期起生效。台積電 2026 年第三季的 29.43 元在 10 月 12 日當週的 `lookahead_on` 與 10 月 19 日當週的 `lookahead_off` 出現。使用獨立記錄的 EPS 時間及原生行情，台積電、環球晶與鴻海合計 370,284 個值對上，修正前有 581 處差異。使用本站相同 OHLCV 與已接入的台積電來源重播，27,948 個值對上，修正前有 90 處差異。報告保留缺少前段事件、無相同 OHLCV 或無收棒時刻的比較排除條件。[原始腳本及匯出索引](../testdata/pine-tv-taiwan-earnings-20261124.json) · [逐棒報告](../reports/pine-taiwan-earnings.json) · [重播指令](../scripts/pine-taiwan-earnings.cjs)

環球晶和鴻海的 24 季對照中，本站基本 EPS 有 6 筆和 TradingView 的 `earnings.actual` 金額不同，公開資訊觀測站的公告日期有 9 筆和 TradingView 落點日期不同。本站目前的基本 EPS 紀錄沒有對應的發布時間。這兩檔的資料接入保留待驗收。例如環球晶 2026 年第一季兩邊都是 3.97 元，環球晶公告在 5 月 5 日，TradingView 樣本在 5 月 26 日出現。鴻海同季本站與公司基本 EPS 均為 3.56，TradingView 實際 EPS 出現 3.52。[公開資訊觀測站重大訊息](https://mops.twse.com.tw/mops/#/web/t05st01) · [環球晶 2026 Q1 新聞稿](https://www.sas-globalwafers.com/en/gwc_news_en_20260505/) · [鴻海 2026 Q1 財務三表](https://image.honhai.com/upload/202605/law_talk/Hon_Hai_1Q26_Results_Chinese_20260514_2941.pdf) · [逐季輸入對照](../reports/pine-taiwan-earnings.json)

台積電另接上 2026 年前三季的 `earnings.standardized`。以合併財報附註的歸屬普通股股東淨利除以稀釋加權平均股數，取到小數第四位，依序為 22.0768、27.2470、29.4256 元。分析截止日及即時執行使用包含這些數值的完整財報 SEC 受理時間。已可取得資料的歷史重播則使用獨立核對的 TradingView 報告日及分鐘落點。[台積電財報附註與受理證據](../internal/httpapi/pine_tsmc_diluted_eps.json)

三檔台股的原始 `earnings.actual`、`earnings.estimate`、`earnings.standardized` 腳本已用四種合併設定核對 v5、v6 日 K 和 v6 的 10、30 分鐘 K。原生同輸入重播的 404,400 個值、本站相同行情與已接入台積電來源的 9,320 個值均相符。修正前有 180 處原生重播差異及 132 處本站重播差異，集中在日 K 的 `lookahead_off`。本站預估 EPS 仍需獨立資料來源，其他標準化 EPS 期間與商品仍待接入。[原始腳本及匯出索引](../testdata/pine-tv-taiwan-eps-fields-20261124.json) · [逐棒報告](../reports/pine-taiwan-eps-fields.json) · [重播指令](../scripts/pine-taiwan-eps-fields.cjs)

鴻海 2024 年第二季、2025 年第二季與 2026 年第一季的三筆本站基本 EPS 為 2.53、3.19、3.56 元，與合併財報相符。TradingView 的 `earnings.actual` 在這三季與同一財報列示的稀釋 EPS 2.50、3.16、3.52 元相同。2026 年第二季和第三季的 `earnings.actual` 則與各季基本 EPS 相同，主要欄位仍須按原始來源逐季核對。報告另列出四位小數與原生財報欄位的差異，以及環球晶 2026 年第一季的基本、稀釋 EPS 與發布日期對照。[公司財報附註索引](../testdata/pine-taiwan-eps-statement-audit-20261124.json) · [TradingView EPS 定義](https://www.tradingview.com/support/solutions/43000744068-what-is-reported-eps/)

`financial()` 和 `request.financial()` 接入台積電 2022 年第一季至 2026 年第三季的單季基本及稀釋 EPS，以及 2022 至 2025 年度 EPS。本站比對損益表的歸屬母公司淨利與申報分子。年度值要求四季齊全，再使用年度財報的股數。台積電 2024 年的原生年度稀釋 EPS 和基本 EPS 都是 45.2518 元，對應基本股數。年報公布兩種 EPS 均為 45.25 元。本站以此規則處理期末申報的同值年度。截止日以完整財報受理時間過濾，已公布資料的歷史落點沿用期末最後交易日的紐約時間零時。[申報索引](../internal/httpapi/pine_tsmc_financial_eps.json) · [台積電 2024 年合併財報](https://investor.tsmc.com/sites/ir/financial-report/2024/TSMC%202024Q4%20Consolidated%20Financial%20Statements_E_0.pdf) · [本站唯讀快照](../testdata/pine-site-tsmc-financial-components-20261125.json)

以同版 TradingView 原始碼與日誌重播，v4 至 v6 的日 K 及 v6 的週、月 K 和六種分鐘 K 共核對 880,612 個原生同輸入值，全部相符。重新以本站財報和相同的本站行情區段重播，55,632 個值相符。原生一小時資料可覆蓋的 30 筆本站單季和年度 EPS 均對上，含先前有差異的 2024、2025 年第四季及 2024 年度稀釋 EPS。未被原生一小時資料涵蓋的早期事件另列於報告。[原始碼與匯出索引](../testdata/pine-tv-taiwan-financial-eps-20261124.json) · [逐棒報告](../reports/pine-taiwan-financial-eps.json) · [重播指令](../scripts/pine-taiwan-financial-eps.cjs)

TradingView 網頁以環球晶的日 K、週 K、月 K 及一小時 K，跨股核對台積電、環球晶與鴻海的基本、稀釋及通用 TTM EPS。三檔的通用值逐棒等於稀釋值，從原生四筆單季值加總與原生 TTM 的差異至多 0.0001 元。以一小時匯出的事件餵入引擎，三個獨立圖表週期有 25,467 個輸出相符，含 13,050 個缺值。[原始碼與四份日誌](../testdata/pine-tv-taiwan-ttm-20261124.json) · [TradingView 基本 EPS 說明](https://www.tradingview.com/support/solutions/43000563520-what-is-basic-eps/)

本站以連續四季的台積電申報 EPS 計算 TTM。2024 年第四季以年度基本 EPS 減去前三季累計基本 EPS。2022、2023、2025 年第四季的分母使用年報期末已發行股數。加總前各季取到小數第五位，加總後取到第四位並在正中央時取末位偶數。原生樣本中的通用欄位與稀釋欄位相等。當分析截止日早於必要申報或缺少任一季時，該窗口沒有新值。[台積電 2024 年前三季合併財報](https://investor.tsmc.com/sites/ir/financial-report/2024/TSMC%202024Q3%20Consolidated%20Financial%20Statements_E_1.pdf) · [台積電 2025 年合併財報](https://investor.tsmc.com/sites/ir/financial-report/2025/TSMC%202025Q4%20Consolidated%20Financial%20Statements_E.pdf) · [本站唯讀查詢指令](../scripts/pine-tsmc-financial-site.cjs)

台積電 2023 年第一季至 2026 年第三季的 45 個 TTM 欄位更新，其金額與落點均對上原生瀏覽器匯出。2026 年第三季基本 TTM EPS 從 98.2634 元修正為 98.2557 元。用相同行情在環球晶日、週、月 K 及一小時 K 逐棒重播 EPS 與缺值，共 8,784 個值相符。其中一小時 K 的本站行情缺少計算自訂四季加總所需的早期 K 棒，相關比較留在暖機排除紀錄。其他台股 TTM 的本站來源待核對。[本次原始碼與四份原生日誌](../testdata/pine-tv-taiwan-financial-components-20261125.json) · [本站唯讀快照](../testdata/pine-site-tsmc-financial-components-20261125.json) · [逐棒報告](../reports/pine-taiwan-ttm.json) · [重播指令](../scripts/pine-taiwan-ttm.cjs)

台積電新增單季基本股數、稀釋股數、歸屬母公司淨利及稀釋普通股股東淨利，並接入已公布的年度股數。首次用台積電日 K 與環球晶日、週、月 K 重播時，1,192 個同輸入值相符，四份匯出各有一個 2026 年第三季稀釋股數差異。重跑原稿時，五組財報欄位使用 11 月 27 日的本站資料，其餘八組沿用 11 月 24 日留存的輸入。原有行情中可逐棒比對的 1,196 個值均相符。兩張日圖各有一根超出舊行情快照的範圍，仍列在排除紀錄。[原始逐棒報告](../reports/pine-taiwan-ttm.json) · [修正後四份圖表的逐棒結果](../reports/pine-tsmc-filing-shares.json)

TradingView 的台積電日 K 以 Pine v4、v5、v6 執行同一組財報請求，各有 298 根與本站行情完全相同的 K 棒。營收、稅前淨利與歸屬母公司淨利的 `FY`、`TTM` 金額、兩種 `gaps` 及會計期間最後交易日的落點均相符。本站依公司申報核對 2024 年第一季至 2026 年第三季的原始科目，並從稅前淨利扣除權益法認列的關聯企業損益。11 筆單季稅前淨利的金額和一小時落點也相符。固定分析日期以包含所需科目的完整申報受理時間決定可用性。[台積電合併財報](https://investor.tsmc.com/english/financial-reports) · [本站唯讀快照](../testdata/pine-site-tsmc-fiscal-periods-20261126.json)

六個受測科目的 `FH` 在原生匯出均為 `na`。此範圍使用已獨立確認的半年資料，避免以季度資料推算原生不存在的序列。原生 v6 以 `calc_bars_count=85` 從 2026 年 11 月 3 日 09:00 開始運算，首棒的 `gaps_on` 與 `gaps_off` 同樣帶入已公布值，次棒起依合併設定處理。相同起點的 58 根本站 60 分 K 重播全部相符。2026 年 9 月 30 日 12:00 的五筆原生更新缺少可逐棒核對的本站分鐘行情。[原始碼與 TradingView 匯出](../testdata/pine-tv-tsmc-fiscal-periods-20261126.json) · [逐棒報告](../reports/pine-tsmc-fiscal-periods.json)

台積電的毛利及營業利益 `FY`、`TTM` 與保留盈餘 `FY` 仍有金額差異。以 2025 年度毛利為例，本站財報為 2,281,293,979,000 元，原生匯出為 2,236,573,126,000 元。已記錄兩者的金額和期末落點，資料口徑待確認。[台積電 2025 年合併財報](https://investor.tsmc.com/sites/ir/financial-report/2025/TSMC%202025Q4%20Consolidated%20Financial%20Statements_E.pdf) · [逐棒報告](../reports/pine-tsmc-fiscal-periods.json)

鴻海和環球晶的 38 份公開重大訊息涵蓋 2022 年第一季至 2026 年第三季。本站財報的 531 筆科目金額與公告相符，包含歸屬母公司淨利、營收及資產負債。環球晶 2022 年第一季少數股權在公告為零，本站無該筆記錄。經核對的 FQ、FY、TTM 樣本依分析截止日判斷可用性，歷史新值落在會計期間最後交易日的紐約時間零時。原生一小時 K 驗證了對應的台北時間 12:00 與 13:00。[公開資訊觀測站歷史重大訊息](https://mopsov.twse.com.tw/mops/web/t05st01) · [公告索引](../internal/httpapi/pine_mops_financial_filings.json)

鴻海 2023 年第一季至 2026 年第三季的 15 份完整財報確認三項單季欄位的原生口徑。`PRETAX_INCOME` 與 `TOTAL_NON_OPER_INCOME` 扣除權益法的投資損益，`TOTAL_LIABILITIES` 扣除遞延政府補助。45 筆修正都以本站金額核對原始報表，再用附註調整。附註最早可用時間採證交所完整財報上傳時間。2026 年第三季的營收可在 11 月 12 日公告後取得，這三個附註欄位到 11 月 16 日才更新。[證交所電子資料查詢](https://doc.twse.com.tw/server-java/t57sb01) · [鴻海 2026 年第三季財報](https://image.honhai.com/upload/202611/financy_by_quarterly/2026Q3_consolidared_report%28c%29_20261116_7309.pdf) · [附註證據](../internal/httpapi/pine_honhai_financial_notes.json)

同版原碼在 TradingView 的七份匯出涵蓋 v4、v5、v6 日 K 及 v6 的週 K、月 K、一小時 K。接入每股盈餘、股本及環球晶折舊與攤銷附註後，491 筆財報更新的金額與落點相符，逐棒相符 129,459 個輸出，含 120,352 個缺值。環球晶毛利與銷貨成本的 30 筆差異及鴻海第四季基本 EPS 的 2 筆缺值已修正。鴻海 2025 年第一季的基本 EPS 來源差異仍待核對。行情不一致或缺少早期資料的區段記錄在重播報告。[原始碼與匯出索引](../testdata/pine-tv-taiwan-financial-filings-20261125.json) · [本站財報快照](../testdata/pine-site-taiwan-financial-filings-20261125.json) · [逐棒報告](../reports/pine-taiwan-financial-filings.json) · [重播指令](../scripts/pine-taiwan-financial-filings.cjs)

本站使用鴻海與環球晶 2022 年第一季至 2026 年第三季的 38 份合併財報附註，逐期核對歸屬母公司淨利，再用附註的加權股數和稀釋損益計算 `EARNINGS_PER_SHARE_BASIC`、`EARNINGS_PER_SHARE_DILUTED`、兩種股數及單季稀釋淨利。年度值使用年度附註。第四季基本 EPS 依逐期可核對的股數或比率計算。環球晶 2024、2025 年第四季使用股本附註的 478,114 千股。新值只在分析日包含完整財報上傳日期時供應，其歷史落點採已驗證的會計期末交易日。[證交所電子資料查詢](https://doc.twse.com.tw/server-java/t57sb01) · [環球晶合併財報](https://www.sas-globalwafers.com/en/investor/financial-information_en/) · [每股盈餘附註索引](../internal/httpapi/pine_issuer_financial_eps.json)

單季和年度 EPS 先取至小數第五位，再取第四位，正中央值取末位偶數。TTM 要求連續四季，將各季取至五位後加總，再依同一規則取第四位。八份原生匯出涵蓋 v4、v5、v6 日 K 及 v6 週 K、月 K、台積電與環球晶一小時 K。兩個主圖的一小時原生更新共 270 筆相符。接入股本附註後，本站輸入的金額與歷史落點相符 256 筆，其餘 14 筆有金額差異。逐棒重播相符 102,789 個輸出，含 88,650 個缺值。所測八組半年欄位在原生與本站均為 `na`。[原始碼與匯出索引](../testdata/pine-tv-taiwan-eps-components-20261125.json) · [逐棒報告](../reports/pine-taiwan-issuer-eps.json) · [重播指令](../scripts/pine-taiwan-issuer-eps.cjs)

鴻海與環球晶的 `TOTAL_SHARES_OUTSTANDING/FQ` 使用本站股本、庫藏股及發行人的股本附註。申報直接提供千股數時依已核對的股數精度。鴻海 2024 年與 2025 年第四季分別由實收股數扣除 1,483,078 股庫藏股，得到 13,889,245,922 與 13,962,738,922 股，基本 EPS 分別為 3.3354 與 3.2381 元。兩家公司 2022 年第四季的稀釋淨利取全年與前九個月申報差額，並用該金額和附註的 EPS 差額計算稀釋股數。環球晶同季的稀釋 EPS 使用單季基本淨利除以這個股數。[股本附註索引](../internal/httpapi/pine_issuer_share_basis.json) · [本站股本科目快照](../testdata/pine-site-taiwan-share-basis-20261125.json) · [TradingView 流通普通股定義](https://www.tradingview.com/support/solutions/43000670331-total-common-shares-outstanding/)

以 Pine v4、v5、v6 實跑 14 份交易圖表匯出，涵蓋日、週、月 K 及六種分鐘 K。前後兩批原生匯出在共同區段的 484,614 個輸出均相符。本站與原生的 38 筆期末流通股數全部相符。整批共有 353 筆財報更新相符，同輸入逐棒相符 452,082 個值，含 406,302 個缺值。另有 17 筆來源金額差異，以及 12 筆缺少較早財報基礎的 2022 年前三季 TTM。[原始碼與匯出索引](../testdata/pine-tv-taiwan-share-basis-20261125.json) · [逐棒報告](../reports/pine-taiwan-share-basis.json) · [重播指令](../scripts/pine-taiwan-share-basis.cjs)

鴻海 2025 年第一季的原生基本與稀釋股數等於 2024 年第一季財報比較欄，本站使用 2025 年第一季的當期申報。當期與包含該季的兩種 TTM EPS 仍有差異。環球晶 2022 年第一季的稀釋股數與基本股數相同於原生匯出，當期財報另列稀釋股數。環球晶 2023 年第三季的原生稀釋淨利等於財報基本淨利，本站使用附註的稀釋淨利。2026 年第二季稀釋 TTM 的小數末位仍有差異。[逐棒報告](../reports/pine-taiwan-share-basis.json)

環球晶 2021 年第三季至 2026 年第三季的 21 份合併財報附註，已和本站 105 筆損益科目及 42 筆現金流年初累計金額核對。本站依附註將列為營業費用的折舊與攤銷計入銷貨成本，並重算毛利與相關比率。2026 年第三季的重分類金額為 42,612,000 元。損益表折舊與攤銷採單季附註，現金流折舊與攤銷採同期累計差額。FY 採年報數額，TTM 以連續四季加總後計算比率。這兩種口徑可重現 2023 年末的不同輸出。固定分析日依完整財報上傳時間限制可用資料。[環球晶 2026 年第三季財報](https://www.sas-globalwafers.com/wp-content/uploads/2026/05/GlobalWafers_2026Q3-consolidated-financial-statement_CN.pdf) · [財報附註索引](../internal/httpapi/pine_globalwafers_costs.json) · [本站現金流與早期財報快照](../testdata/pine-site-taiwan-gwc-costs-20261125.json)

TradingView 的 13 份匯出涵蓋 v4、v5、v6 日 K 及 v6 週、月與六種分鐘 K，主圖使用台積電與環球晶。兩檔股票的日 K 確認週期落點，一小時 K 的重疊範圍另逐筆確認時段。556 筆財報更新的金額與落點相符，本站在同輸入範圍內的 371,084 個逐棒輸出均相符，含 349,938 個缺值。環球晶的半年毛利與銷貨成本在這批匯出與本站重播中均為 `na`。2022 年第一季的 8 筆 TTM 缺少本站 2021 年第二季資料。其他公司、期間、即時更新與行情輸入不同的區段仍待驗收。[原始碼與匯出索引](../testdata/pine-tv-taiwan-gwc-costs-20261125.json) · [逐棒報告](../reports/pine-taiwan-gwc-costs.json) · [重播指令](../scripts/pine-taiwan-gwc-costs.cjs)

TradingView 瀏覽器的 `request.currency_rate()` 匯出以 BTCUSDT 為主圖。Pine v5 和 v6 共重播 754 根一小時、四小時及日 K。USD／TWD 雙向各使用 `FX_IDC` 商品實際匯出的前一日收盤價及下一交易段開盤時間。逐棒檢查大小寫、預設幣別、同幣及無效幣別，繪圖、日誌、OHLCV 與貨幣常數共 20,432 項相符，包含 3,016 個缺值。四小時 K 跨過匯率生效點時，照開棒時間保留當時適用的匯率。18 個 v5 和 56 個 v6 `currency.*` 常數已有同版原生值。TradingView v5 拒絕 `currency.TWD` 和 `currency.CNY`，但可用字串 `"TWD"` 請求台幣匯率。[原始腳本與 Pine Logs](../testdata/pine-tv-btcusdt-fx-20261124.json) · [資料集逐棒報告](../reports/pine-dataset-syntax.json)

USD／JPY、EUR／USD、EUR／JPY 的候選 `FX_IDC` 報價在每版的 330 根原生觀測中都有差異。本站生產匯率來源、其他幣別與即時更新仍待驗收。[原生資料請求規格](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#requestcurrency_rate)

Pine v5、v6 的 `request.security()` 和 `request.security_lower_tf()` 以本站已登錄的匯率與行情建立指定幣別的次級執行環境。價格在表達式運算前換算。週 K 按各交易日換算後的日 K 取開高低收，保留來源成交量和實際開收時間。匯率所屬的交易日取外匯日 K 的收棒日期。台積電 2026 年 10 月 26 日休市時，歷史 `lookahead_on` 在 BTCUSDT 日 K 仍按週曆對齊該週，輸出的 `time` 仍為 10 月 27 日第一個交易時段開盤。[TradingView 貨幣參數規格](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#currency) · [原始換匯匯出](../testdata/pine-tv-price-currency-20261124.json)

跨商品重播在暖機後比對每版 35 根主圖日 K 和 115 個一小時陣列元素。v6 另比對 28 根台積電日 K 的同圖動態幣別、轉換後商品代碼再次請求與巢狀回到原幣。11,242 個日誌與繪圖欄位全部相符，包含 24 個休市缺值。換算前的引擎有 4,658 處差異。v4 原生編譯器拒絕 `security(currency=...)`，本站會在舊版執行器回報該參數。其他商品、幣別、合併選項及即時換匯仍待同資料驗收。[跨週期逐棒報告](../reports/pine-security-parity.json)

TradingView 的 v5 與 v6 原碼以 BTCUSDT 日 K 及一小時 K 請求台積電日、週、月 K 和 TWDUSD 日 K。逐棒比對四種 `gaps` 與 `lookahead` 組合的開收時間、收盤價、`close[1]` 和條件式 `na`。日 K 的 `gaps_on` 搭配 `lookahead_on` 會在週月曆的初次落點出值，外匯隔夜日 K 依收棒交易日對齊。原始的日以上行情在未指定 `calc_bars_count` 上限時，使用來源已有的歷史資料暖機。一小時 K 請求月 K 且讀取 `close[1]` 時，使用原生匯出的八月 K 作為九月 K 的前值。重播 60,720 個欄位值，包含 21,090 個缺值，修正前的 822 處差異已歸零。即時、其他日曆組合與還原行情的長期暖機仍待逐項核對。[原始腳本與六份匯出](../testdata/pine-tv-calendar-merge-20261124.json) · [逐棒報告](../reports/pine-security-parity.json)

另以原生 v5 編譯與 Pine Logs 核對 `currency.INR`、`currency.MYR`、`currency.USDT` 及 `currency.ZAR`。本站執行同一份原碼取得相同字串，v5 已有 22 個貨幣常數通過核對。[原始匯出與程式](../testdata/pine-tv-calendar-merge-20261124.json)

另在 TradingView 執行 Pine v1、v2、v3、v4 和省略版本宣告的原碼，以 BTCUSDT 的 47 根已收棒日 K、216 根一小時 K 請求台積電日週月 K 及 TWDUSD 日 K。驗證 v1、v2 與省略宣告同樣以歷史預先合併為預設，`gaps` 接受布林值。v3、v4 預設等來源收棒，另核對四種具名合併組合。日 K 對齊交易日與週月邊界，原始開收時間、收盤價、前收與 `na` 依版本比較。49,444 個繪圖值相符，包含 20,659 個缺值，修正前有 1,448 處差異。v1、v2 各另核對 `barmerge.gaps_on`、`barmerge.lookahead_off` 及具名 `lookahead=false` 的編譯拒絕條件。不同市場、交易時段與即時更新仍須逐項核對。[十份原生匯出與六個診斷](../testdata/pine-tv-legacy-calendar-20261124.json) · [逐棒報告](../reports/pine-security-parity.json)

TradingView 網頁在 Pine v1 至 v4 接受 40 個相異的 `security()` 請求，在編譯時拒絕 41 個。v4 核對了函式內請求、重複參數、變數別名、具名參數及未被輸出使用的請求。改用 `gaps_on`、`lookahead_on` 或把週期字串從 `"D"` 改為 `"1D"` 都會另計一次。可達的 `financial()` 請求使用同一上限。未被使用的無效商品請求可通過編譯及繪圖。[v3 及更早版本的請求規格](https://www.tradingview.com/pine-script-docs/v3/appendix/pine-compilation-errors/#script-requesting-too-many-securities) · [v4 請求規格](https://www.tradingview.com/pine-script-docs/v4/appendix/pine-compilation-errors/#script-requesting-too-many-securities)

本站使用各次原生匯出的 BTCUSDT 日 K，加上同商品的 39 根先前日 K 暖機。9 支原始腳本的 2,700 個繪圖值相符，每份匯出包含 299 根已收棒與一根當時形成中的快照。另核對 14 個編譯或繪圖結果，其中 12 個拒編案例與 TradingView 的位置和訊息相符。[原始腳本、CSV 與診斷](../testdata/pine-tv-legacy-request-budget-20261124.json) · [逐棒報告](../reports/pine-security-parity.json)

TradingView 網頁另核對 v2 至 v4 的請求作用域。會影響輸出的變數，其初始化及後續的寫入可能各自占用額度，包含繪圖後的寫入。所有寫入均未被輸出使用的變數可以略過其請求。v2 至 v4 都拒絕在迴圈內直接呼叫 `security()`，v4 也拒絕在 `for` 表頭呼叫，以及在 `if` 區塊本體直接呼叫 `security()` 或其他五個舊版資料集函式。v4 允許在迴圈呼叫內含資料請求的函式，使用相同參數的呼叫可共用額度。v2、v3 的相應迴圈呼叫在其結果被使用時會產生編譯診斷。[原始腳本與原生診斷](../testdata/pine-tv-legacy-request-scopes-20261124.json)

這批 v2 至 v4 的 10 支原碼，用 BTCUSDT 日 K 逐棒重播 3,000 個繪圖值，差異為零。28 個拒編案例的訊息與位置相符，另核對 10 個可編譯繪圖案例。修正前，未使用變數的無效商品請求使其中一份 300 棒樣本缺少輸出。[逐棒報告](../reports/pine-security-parity.json)

TradingView 網頁確認，`break` 或 `continue` 後仍有輸出依賴的請求會占用額度，跳轉條件所用的請求也會計入。v4 在這批單一請求函式案例以 `for` 起點初始化請求，包含非零起點、倒序及從索引計算的引數。跳過所有迭代時，已使用的無效商品仍回報錯誤，迴圈從未計算回傳表達式時則回傳 `na`。原始樣本也涵蓋 v2、v3 使用同層跳轉迴圈回傳值時的診斷，以及 v4 的 `if` 分支回傳型別。[TradingView v4 迴圈規格](https://www.tradingview.com/pine-script-docs/v4/language/expressions-declarations-and-statements/#for-statement) · [原始腳本與匯出](../testdata/pine-tv-legacy-loop-transfers-20261124.json)

使用 BTCUSDT 日 K 與同商品 40 根更早的日 K 暖機，7 支原碼的 6,300 個繪圖值逐棒相符，包含 1,200 個缺值。26 個編譯拒絕案例的訊息與位置相符，另驗證 3 個可繪圖案例及 1 個無效商品錯誤。上一版在迴圈跳過第一次計算後有 1,344 個繪圖值差異。[逐棒報告](../reports/pine-security-parity.json)

另在 TradingView 網頁執行三支 Pine v4 原始腳本，比對複合函式的多筆請求、函式內 `var` 計數、不同呼叫路徑的具名參數、以變數回傳的請求元組及巢狀迴圈。請求依各層迴圈起點初始化，函式內的一般運算與狀態則隨實際迭代更新。每支腳本以原生匯出的 300 根 BTCUSDT 日 K 和 3,086 根先前日 K 重播。5,400 個繪圖值全部一致，修正前有 3,000 個差異。三份原生匯出均保留當時形成中的最後一棒及一筆已收棒成交量修訂。被跳過的無效商品仍重現執行期錯誤。[原始腳本、原生 CSV 及診斷](../testdata/pine-tv-legacy-request-extraction-20261124.json) · [逐棒報告](../reports/pine-security-parity.json)

TradingView v4 的函式直接把 `security()` 寫成回傳元組的一項時，已核對 31 個原生拒編案例，涵蓋原先回報 `#loc_7` 的原碼、單欄請求、迴圈呼叫與計算後的歷史索引。修正後訊息、行號與欄位一致。兩個未使用回傳值的案例仍能編譯。v4 的 `security()` 運算式可接收元組，也可從回傳元組的函式取得多個值。[TradingView v4 元組支援公告](https://www.tradingview.com/blog/en/tuple-support-for-the-security-function-in-pine-script-18316/) · [原始腳本與診斷](../testdata/pine-tv-request-tuples-20261124.json)

在日 K 主圖逐棒核對 v4 的元組、前收、三期週均線、布林值、週 K 開收時間與三組合併選項。重播用 299 根已收棒的日 K 和獨立匯出的週 K。最後一棒仍在形成中，兩次匯出的收價快照分別為 61,355.90 和 61,433.40 USDT，原始數據保留待同時刻對照。另用原生 v5、v6 腳本核對各 300 根日 K 的直接回傳請求元組。共 6,283 個繪圖值相符，包含 1,283 個缺值。跨商品、即時週 K 及其他元組用法仍待原生對照。[原生匯出索引](../testdata/pine-tv-request-tuples-20261124.json) · [逐棒報告](../reports/pine-security-parity.json)

## 行為與已知缺口

| 項目 | 目前行為與待核對部分 |
| --- | --- |
| 版本與函式庫 | 個股圖表執行宣告 `//@version=6` 的原稿。v1 至 v5 暫緩支援，省略版本宣告時按 v1 提示使用者。函式庫依作者、名稱與發行版本讀取。v6 文法、型別、內建函式與匯入行為均列入逐項驗收。 |
| K 線與時間 | 圖表提供六種分鐘 K 與日、週、月 K。次級請求可使用秒 K 及 1T、10T、100T、1000T 逐筆 K。台股投影支援休市日及縮短的最後一根分鐘棒。台積電與 BTCUSDT 的自訂分段、跨夜時段及時區已有同版逐棒核對。台股九種高週期倍數的日 K 及一小時 K 歷史對照已通過。歷史修訂會觸發重算。未來交易日投影、其他倍數、圖種與即時重算仍待驗收。 |
| 台股日成交量 | 台積電 2026-11-20 的本站日總量為 88,179,393 股。七筆鉅額成交共 633,000 股，Pine 日 K 的成交量為 87,546,393 股，與當日 TradingView 圖表顯示的 87.55M 相符。圖表讀值的精度只到 0.01M。週、月 K 採同口徑日量累計，缺少交易涵蓋證據的上市日量保留缺值。 |
| 跨商品與週期 | 次級資料由相同截止日的本站行情供應。以固定 OHLCV 比對跨股高週期 SMA、不同版本的巢狀請求，以及台積電五分鐘主圖與兩、三分鐘來源的歷史合併及陣列。其他商品、週期、動態組合與即時棒仍須逐項驗收。 |
| 財報 | 通用對應涵蓋 28 項 FQ 欄位，含歸屬母公司淨利，以及營業、投資與籌資活動的淨現金流。現金流優先使用直接揭露的期間金額，單季可由同一會計年度內相鄰兩份已公開的年初累計報表相減。環球晶另按財報附註核對毛利、成本、營業費用、折舊與攤銷。可加總的季損益及台積電 TTM EPS 使用連續四季。年度 EPS 依年度揭露的加權股數或 EPS。固定分析日只讀取已公布且修訂吻合的記錄。台積電、鴻海和環球晶的已核對欄位採期末交易日的歷史落點。其他財報 ID 或期間需登錄相應來源。[未登錄申報的股票](#未登錄申報股票的財報與換股比例)改讀本站財報，待驗證。 |
| 股利與其他來源 | Pine v6 原稿可用 `request.*()` 請求本站收錄的台股資料。現金股利與拆股的一小時 K 與日 K 生效位置已有同版日誌。本站保留交易所拆股比例及現金還原價依據，也提供有申報依據的台積電實際 EPS。`dividends.net` 與未登錄股票的拆股比例由本站紀錄推算，見[下節](#未登錄申報股票的財報與換股比例)。其他股票、欄位及事件日期依本站資料逐項驗證。 |

### 未登錄申報股票的財報與換股比例

本節的推算均屬待驗證，尚無 TradingView 原生逐棒對照，不計入發布門檻。

**財報。** 台積電、鴻海、環球晶以外、且沒有登錄公告證據的上市櫃股票，`request.financial()` 改讀本站 FinMind 財報。2026 年 12 月 2 日的資料庫中，損益表、資產負債表與現金流量表分別涵蓋 2,480、2,454 和 2,453 家公司。損益表為單季金額，第四季亦同；現金流量表為年初累計金額。以上兩點均以台積電與聯發科的原始紀錄核對。

- 會計年度一律視為 12 月結束。
- 歷史公告時間未收錄。某期財報在分析日已過法定申報期限，或本站在分析日前已存有該筆紀錄時，才可讀取。期限為第一季 5 月 15 日、第二季 8 月 14 日、第三季 11 月 14 日，年報次年 3 月 31 日。
- 落點、成本正負號與百萬元精度沿用鴻海、環球晶已核對的作法：FQ、FY、TTM 落在期末最後交易日，FH 落在期末後第一根 K 棒。

以三家已核對股票的本站財報與其登錄序列並列，1,695 筆相同。461 筆不同，差異來自 TradingView 採用的財報附註定義：

- 資本公積只計股本溢價。
- 保留盈餘只計未分配盈餘。
- 現金含短期投資。
- EPS 有四位小數。
- 毛利與成本有附註調整。

本站財報沒有這些附註科目，因此其他股票的這幾個欄位預期與 TradingView 不同。金融控股公司沒有毛利、營業利益與流動資產負債科目，回傳空序列。

**推算的財報欄位。** 下列 36 個財報 ID 由本站財報科目組合而成，適用於所有股票，期間依 TradingView 目錄允許的範圍。資產負債表科目在 TTM 比率中取季末金額；選填科目缺漏時以 0 計，必要科目或分母缺漏時該期不輸出。

| 類別 | 欄位與公式 |
|---|---|
| 應收應付 | `ACCOUNTS_RECEIVABLES_NET`、`TOTAL_RECEIVABLES_NET`、`OTHER_RECEIVABLES`、`ACCOUNTS_PAYABLE`：含關係人科目 |
| 其他資產負債 | `PREPAID_EXPENSES`、`OTHER_CURRENT_ASSETS_TOTAL`、`OTHER_CURRENT_LIABILITIES`、`INTANGIBLES_NET`、`INVESTMENTS_IN_UNCONCSOLIDATE`、`DEFERRED_INCOME_CURRENT`（合約負債）、`PROVISION_F_RISKS`（流動負債準備） |
| 負債 | `SHORT_TERM_DEBT` = 短期借款 + 一年內到期長期負債；`LONG_TERM_DEBT` = 長期借款 + 應付公司債；`TOTAL_DEBT` 為兩者合計；`NET_DEBT` = 總負債 − 現金 |
| 損益 | `INCOME_TAX`、`MINORITY_INTEREST_EXP`、`NET_INCOME_BEF_DISC_OPER`、`DISCONTINUED_OPERATIONS`；`EBIT` = 稅前淨利 + 利息費用；`EBITDA` = EBIT + 折舊 + 攤銷 |
| 現金流 | `CAPITAL_EXPENDITURES`（取得不動產廠房設備，負值）、`FREE_CASH_FLOW` = 營業現金流 + 資本支出、`DEPRECIATION`、`AMORTIZATION`、`CASH_FLOW_DEPRECATION_N_AMORTIZATION`、`ISSUANCE_OF_LONG_TERM_DEBT`、`REDUCTION_OF_LONG_TERM_DEBT` |
| 比率 | `DEBT_TO_EQUITY`、`DEBT_TO_ASSET`、`LONG_TERM_DEBT_TO_EQUITY`、`LONG_TERM_DEBT_TO_ASSETS`、`CASH_TO_DEBT`；`EBITDA_MARGIN`、`FREE_CASH_FLOW_MARGIN` 以百分比表示 |

鴻海長期負債的半年報、環球晶的攤銷與折舊仍沿用各自已核對的附註路徑。TradingView 的總負債含租賃負債，本站財報沒有該科目；本站財報的股本溢價與未分配盈餘科目也與 TradingView 不一致，例如台積電 2024 年底分別為 337 億與 246 億，因此資本公積與保留盈餘維持財報總額。資產報酬率、權益報酬率、企業價值及其他需要期間平均或市值的欄位尚未推算。

**匯率。** `request.currency_rate()` 改讀新增的 FinMind `TaiwanExchangeRate` 資料集（臺灣銀行牌告，依幣別分列，共 19 種外幣）。

- 外幣對新台幣取即期買賣中價，即期缺漏時改用現金買賣中價。
- 兩種外幣之間以同日新台幣匯率交叉換算。
- 牌告於下午收盤，自下一個交易時段起適用。
- 資料由背景排程匯入，匯入前請求會回傳「尚未匯入」。
- TradingView 使用 FX_IDC 前一日收盤，數值預期略有不同，待驗證。

**指數。** `TWSE:TAIEX` 與 `TPEX:IX0043` 可作為 `request.security()` 的商品。

- 日、週、月 K 由本站 `market_bars` 的官方指數日線組成，2020 年 11 月 19 日起，無成交量。
- 分鐘與秒、tick 週期回傳錯誤。
- TradingView 的實際代號與跨商品合併時點待驗證。

**商品資訊。** 沒有登錄揭露資料的上市櫃股票，改用以下來源：

- `syminfo.shares_outstanding_total`：取分析日可見的最新資產負債表，普通股股本以面額 10 元換算，取六位有效數字後扣除子公司持有的庫藏股。台半的 TradingView 值為 247,716,000 股，未扣除 2,999,750 股庫藏股，與已登錄股票的作法不同，待驗證。非 10 元面額的股票也待驗證。
- `syminfo.shareholders`：取集保每週股權分散表的總人數。TradingView 使用年報人數，兩者在年報之間會有差異。
- `syminfo.sector`：依交易所產業別對應 TradingView 的類股，例如半導體業對應 Electronic Technology。橫跨多個類股的產業別不輸出；`industry` 與英文 `description` 本站沒有來源，維持空白。

已登錄股票（台積電、鴻海、環球晶、中華電等）的來源不變。`pine_profile_shares.go`、`pine-issuer-profiles.ts`、`pine-feed.ts` 等原始碼的雜湊綁在既有驗收報告上，新增的推算邏輯一律放在新檔案，不修改這些已綁定的檔案。

**換股比例。** `request.splits()` 先用已登錄的交易所公告；同一天沒有登錄公告時，改由本站交易所紀錄推算：

- 分割與面額變更取變更前後參考價的整數比，例如國巨 2025 年 8 月 25 日為 4:1。
- 股票股利依每股配股金額除以面額換算，例如 2063 在 2026 年 10 月 28 日為 11:10。面額由財報股本除以交易所的已發行股數推算，推不出來時用 10 元；面額 0.5 元的 5314 在 2026 年 8 月 14 日每股配 1.5785 元，是 4157:1000。
- 減資是保留比例，取到小數第六位後捨去到第三位，例如長榮 2022 年是 2:5、國巨 2022 年是 159:200。事件日是停牌的第一個開市日，復牌之後才看得到。
- 非整數比例的價格紀錄仍回傳缺少換股比例的錯誤。
- 減資比例恰好是整千分之一時，TradingView 有 12 檔少千分之一（中環的 0.94 顯示為 939:1000），是它的進位誤差，站內維持正確值。

**預設行情的配股還原。** 個股頁與選股器的預設行情，對沒有人工登錄的股票，把股票股利當分割還原：除權日以前的價格乘以 1000 / (1000 + 100 × 每股配股元)，四捨五入到小數第六位，成交量除以同一個數。人工登錄的股票維持原本的來源。依據是 2026 年 12 月 7 日的 TradingView 選股器價格探針，台灣 50 中 11 檔配股股票的十個日期全部相同。這個比例和上面的 `request.splits()` 有兩點不同：

- 每千股配發的股數不取整數。例如玉山金 2025 年 7 月 22 日每股配 0.10015129 元，TradingView 的比例是 1.010015，不是 1.01。
- 比例四捨五入，不是無條件捨去。例如第一金 2025 年 8 月 7 日每股配 0.25 元，比例是 0.975610；人工登錄的配股捨去為 0.975609，收盤價 27.30 還原後第四位小數就不同。

有股東認購權的現金增資，預設行情同樣還原。比例是除權參考價公式：前一交易日收盤價 P、每股認購率 r（股利政策的認購率是每百股的股數）、認購價 S，除權日以前的價格乘以 (P + r × S) / ((1 + r) × P)，取到小數第六位，成交量除以同一個數。這和人工登錄的現金增資（例如 3311、3321）用的是同一個公式。同一天也有配股時，兩個比例相乘。依據是同日的 TradingView 選股器探針，另外用一份自選清單掃描 25 檔，每檔一次現金增資：

- 只有現金增資的 8 檔全部相同。
- 同一天也除息的 11 檔中有 9 檔相同。1605 的比例只有用除權日當天的收盤價 21.2 才算得出來，視為 TradingView 的資料問題，本站不跟隨。5284 當時完全沒有還原，2026 年 12 月 28 日查明是改價重辦（見下一項）。
- 現金增資在 90 天內用同一個認股率（相差 1% 以內）重新公告除權日，只算最後一次；認購價不低於前一交易日收盤價時不還原；公告沒有認購價時，由交易所的除權參考價反推。前兩項依 12 月 28 日在 TradingView 圖表讀到的 19 組與 10 次。
- 同一天也配股的 6 檔只有 2614 相同（兩個比例相乘；比例先各自取到六位再相乘，或相乘後才取，這份資料分不出來）。其餘 5 檔（1529、2845、6825、7610、8104）的比例，用這些條件的任何公式都算不出來。12 月 8 日使用者決定以本站依官方資料算出的比例為準（現金增資比例乘以配股比例），不再追查 TradingView 的算法。
- 成交量和配股一樣，乘以同一個比例。

[比對結果](pine-screener.md#兩邊對照階段-d)

股票股利是以面額計的金額，所以每千股配發的股數是 1000 × 每股配股元 ÷ 面額。只有兩家公司的面額不是 10 元而且配過股：5314（2026 年 8 月 14 日係數 0.240556）和 8932（2024、2025、2026 年各一次），與 TradingView 相同。

**減資。** 預設行情把減資前的股價乘上「減資前股數 ÷ 減資後股數」，取 6 位有效數字，成交量除以同一個數，復牌日起不調。`adjustment.splits` 相同；`adjustment.dividends` 另外扣掉退還的現金。依據是 2026 年 12 月 27 日在 TradingView 取的 2021 年 8 月以後 212 次減資（183 檔，涵蓋上市、上櫃、彌補虧損、現金減資、同時配息、一年內多次）：

- 係數只看股數，和交易所的減資後參考價無關。長榮 2022 年 9 月 19 日每千股留 400 股，減資前的 80.8 元變成 202 元；參考價 187 元另外扣掉了退還的現金。
- 現金減資退還的面額（10 元 ×（1 − 保留比例），取 6 位小數）算是現金股利，出現在 `request.dividends()`，日期是停牌的第一個開市日；停牌期間除息的現金股利加在一起（奇偶 2024 年 11 月 1 日是 1.1 + 2.9 = 4 元）。彌補虧損的減資沒有現金。
- 本站沒有「每千股換發幾股」的資料，保留比例依序用這兩種方法推算：
  1. 交易所每日已發行股數在減資前後的比，而且算出來的參考價要和公告的相符（上市捨去到分，上櫃四捨五入到分，停牌期間的現金股利也要扣掉）。
  2. 沒有這種股數變動，或同時有別的增減資時，由參考價反推；參考價進位造成的誤差超過 0.3% 就不推算。
- 到 2026 年 12 月 24 日的 218 次減資都推得出來，207 次用股數、11 次用參考價。能比對的 212 次裡，192 次的係數和 TradingView 完全相同，199 次差不到 0.001%，最多差 0.05%（大東 2026 年 9 月 29 日，TradingView 用每千股 861 股，交易所股數是 860.6 股）。
- 推算不出來時維持原樣：預設行情不還原，明確指定 `adjustment.splits`／`adjustment.dividends` 時回報缺少股數。目前只有和成（1810）2022 年 10 月 21 日至 2023 年 5 月 11 日這段分析日期是這樣，因為交易所的股數晚了七個月才更新，參考價又太接近面額。
- 分析日早於復牌日時不還原，`request.splits()`、`request.dividends()` 和財報也都看不到這次減資。復牌當天交易所股數還沒更新時先用參考價推算，隔天更新後可能差到 0.05%（長榮 2.50007 → 2.5）。
- 已登錄的減資（同泰兩次）維持公告的比例。
- 逐根核對 184 檔在最近一次減資以前的 118,032 根日 K 收盤：151 檔每一根都到小數第四位相同，24 檔的差距在 0.05% 以內，另外 9 檔的差距來自減資以外的現金增資、配股，或下一項的華冠。60 分、5 分、週、月 K 也和 TradingView 相同。
- 華冠（8101）2024 年 11 月 19 日的減資（每五股換一股）不在證交所「減資恢復買賣參考價格」的清單裡，FinMind 因此也沒有。它從 8 月 22 日起停止買賣，換發新股後才恢復：發行股數 9 月 13 日從 72,831,078 變成 14,566,216，停止買賣前收盤 1.90 元，恢復當天的參考價 9.50 元。本站依這些證交所資料補登一筆（`internal/store/migrations/089_reduction_8101.sql`），係數 5 和 TradingView 相同。
- 秒 K 和逐筆 K 的 `request.footprint()` 是拿原始逐筆成交量核對，還原過的 K 棒對不上，所以減資日以前沒有足跡；分鐘以上週期不受影響。這和分割、配股相同。

[原始事件與比對](../testdata/pine-tv-taiwan-capital-reductions-20261227.json)

**淨股利。** TradingView 的台股 `dividends.net` 不是稅後金額，而是毛股利依除息日當天及之後的配股、現金增資與分割還原：每次事件的比例（算法見「權益與股數」一項）取倒數、四捨五入到 6 位小數，再像毛股利一樣存成單精度、9 位有效數字，連乘到毛股利上；其後沒有事件時為缺值。

- 元大台灣50 在 2025 年 6 月 18 日一拆四之前的各筆淨股利，正好是單精度毛股利的四分之一，例如 2025 年 1 月 17 日為 0.6750000125；之後三筆為缺值。
- 台汽電 2025 年 7 月 1 日的 2.0999999 元，因 2026 年 3 月 27 日的現金增資是 2.0382893365 元；寶雅 2026 年 7 月 16 日的 25.5 元，因 8 月 10 日一拆十是 2.5500000255 元。12 月 27 日核對的公司裡，毛股利相同、認購價也相同的都到第 10 位小數一致。
- 台積電 2007 至 2009 年的淨股利符合當年及其後各 0.5% 配股，2010 年以後為缺值。
- 尚未取得原生對照的部分：分析日早於拆股日時的歷史值，以及台積電 2006 年隱含 2.995% 而非公告 3% 的配股比例。
| 成交量足跡 | 台股日、週、月及六種分鐘圖依可取得的子 K 判定買賣方向並按腳本指定列寬分配成交量。台積電、鴻海已有原生分價列及跨股逐棒對照，本站行情差異、盤中更新與其餘參數繼續逐項驗證。[實測範圍](#v6-台股成交量足跡與分價買賣量) |
| 特殊圖種 | Heikin-Ashi、Line Break、固定格距收盤價 Renko、固定反轉 Kagi，以及固定格距的 Close／HL 點數圖已有 TradingView 網頁原碼與逐棒匯出。Renko 與點數圖可請求 ATR 模式。深層來源取樣、ATR 格距、Renko OHLC 模式、PercentageLTP 與即時更新仍待驗收。 |
| 繪圖、策略與即時執行 | 圖層、模擬成交及交易明細由同次執行提供。Pine v6 的逐 tick 回滾、成交順序、部位反轉、費用、滑價及修訂後重算仍需官方逐棒對照。 |

## 對照依據

- [Pine Script 參考手冊](https://www.tradingview.com/pine-script-reference/v6/) 與 [版本宣告](https://www.tradingview.com/pine-script-docs/language/script-structure/)
- [執行模型](https://www.tradingview.com/pine-script-docs/language/execution-model/) 與 [策略](https://www.tradingview.com/pine-script-docs/concepts/strategies/)
- [跨週期與資料](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/) 與 [財報可用方式](https://www.tradingview.com/support/solutions/43000564727-what-financial-data-is-available-in-pine/)
- [函式庫與指定版本](https://www.tradingview.com/pine-script-docs/concepts/libraries/)
