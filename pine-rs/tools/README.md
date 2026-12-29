# pine-rs/tools

Rust Pine 引擎的對照工具。JavaScript 引擎（`web/dist/pine-runtime.js`）是基準：Rust 引擎要對同樣的輸入給出同樣的結果，才能取代它。

| 檔案 | 用途 |
| --- | --- |
| `node-engine.cjs` | 不用瀏覽器執行引擎：與 `web/tests/browser/pine-test-browser.cjs` 相同的 `executeChart()`，引擎改在 Node 的 worker thread（或 Rust `pine-host` 子程序）裡跑；可選擇把整段對話記成 ndjson |
| `headless.cjs` | 讓原本靠瀏覽器的腳本（`scripts/pine-v6-probe.cjs`、`pine-v6-logs.cjs`、`pine-taiwan-v6-realtime.cjs`、`pine-taiwan-*.cjs`）不經修改改用 `node-engine.cjs` |
| `probe-headless.cjs` | 依序重播 `testdata` 裡全部 TradingView v6 原生探測，並與 `reports/` 裡已提交的報告逐欄比對。加 `--browser` 就在真正的 Chrome 裡跑；再加 `--engine rust` 用該建置的 `pine-rust-worker.js` 與 `pine-engine.wasm`（`PINE_ENGINE=rust`），並列出退回網頁引擎的次數與理由 |
| `js-pine-host.cjs` | `pine-host` 的替身：JavaScript 引擎套上 Rust 主機的 stdin/stdout 協定，用來驗證協定與 `rust` 路徑本身 |
| `capture-engine.cjs` | 記錄伺服器（`pine-screen-host`）與引擎之間的訊息 |
| `parse-compare.mjs`、`parse-oracle.mjs`、`parse-fuzz.mjs` | 剖析器對照 |
| `gen-intel-libm.mjs`、`intel-libm-vectors.mjs` | 數學函式向量 |
| `engine-oracle.cjs` | 一個引擎（JavaScript worker 或 Rust `pine-host`）連續做多次靜態執行；可取得轉譯後的 JavaScript、原始 `context.plots`、Rust 各階段耗時 |
| `dump-transpiled.mjs` | 印出引擎實際執行的 JavaScript（DESIGN.md §0.3）、原始 plots 與模型 |
| `diff-run.mjs` | 差異比對：同一腳本、同一批 K 棒，兩個引擎的原始 plots（數值逐位元）、模型、錯誤文字；也是其他工具共用的模組 |
| `gen-phase1.mjs`、`fuzz-phase1.mjs` | M2 第 1 階段的語法產生器，與「產生的腳本 × 多組 K 棒」的大量對照 |
| `gen-phase4.mjs` | M2 第 4 階段（使用者函式）的語法產生器：以 `gen-phase23.mjs` 為基礎，加上函式宣告（參數、型別標註、預設值）、多處呼叫、`?:` 裡的條件呼叫、迴圈裡的呼叫、包裝函式、具名引數、元組函式；用 `fuzz-phase23.mjs --generator gen-phase4.mjs` 執行 |
| `gen-phase5.mjs` | M2 第 5 階段（字串、顏色、陣列、對照表、矩陣、自訂型別、方法、列舉）的語法產生器：以 `gen-phase4.mjs` 為基礎，加上 `str.*`（含 `str.tostring` 的格式與 `format.mintick`、`str.format`、`str.format_time`）、`color.*`（常數與計算的色彩、會被折疊的 `color.new`）、陣列（建構、方法呼叫與命名空間呼叫、統計函式、`for … in`、陣列參數）、`map.*`（含物件的對照表）、`matrix.*`（含 `for row in m`、行列式、反矩陣、乘法與次方）、`type` 與 `T.new`、物件陣列、回傳物件或陣列的函式、欄位讀寫與歷史、`copy()`、使用者方法（含與內建方法同名、依型別多載）、`enum`、`str.format` 的日期格式，以及會走錯誤路徑的寫法（索引越界、`str.substring`／`str.repeat` 的錯誤、na 物件的欄位）；字串、顏色直接畫成 plot 的值（原始 plots 會帶文字），陣列經 `str.tostring`；用 `fuzz-phase23.mjs --generator gen-phase5.mjs` 執行 |
| `gen-phase6.mjs` | M2 第 6 階段（帶狀態的內建函式：`ta.*`、`fixnan`、`math.sum`）的語法產生器：以 `gen-phase5.mjs` 為基礎，在數字與條件的位置隨機放入 `ta.*` 呼叫；長度多為小整數，也有 0、1、負數、小數、na、大於 5000 與計算出來的長度；來源含 na 與 ±Infinity 連續段的種子全域變數（`srcNa`、`srcInf`、`srcFlat`）、歷史參照（`close[1]`）、具名引數；呼叫出現在 `?:` 分支、`and`／`or` 右側、迴圈裡（同一根重複求值）、從多處呼叫的函式裡；元組函式（`ta.macd`、`bb`、`kc`、`supertrend`、`dmi`、`vwap` 帶寬）放在元組宣告；並有走錯誤路徑的長度（RE10001／RE10003／RE10004、`Invalid array length`）；用 `fuzz-phase23.mjs --generator gen-phase6.mjs` 執行 |
| `gen-phase7.mjs` | M2 第 7 階段（輸出與通知合約）的語法產生器：約三成腳本先放一段 `gen-phase6.mjs` 腳本的本體，再加上 `label.new`（位置與具名引數混用；na 與計算出來的 x、y，每種 xloc／yloc／style／size／textalign／字型／格式常數，na 與全透明的顏色，空字串與空白文字，提示）、每根新建與 `var` 的標籤、沒被使用的 `var` 標籤（死碼：不會建立）、if 區塊裡、迴圈裡（每根多個，跑 400 根以上時超過 `max_labels_count + 5` 而被收集）、函式裡（多處呼叫）建立的標籤、setter 與 getter 的兩種寫法、`label.delete`（含 `lb[1]`）、`label.copy`、`array.size(label.all)`、最後一根與其右側的標籤（通知讀的就是這些）；`plotshape`／`plotchar`／`plotarrow`（值 true／false／0／na／負數，顏色 na／透明／每根變色，display、≤ 0 的 offset、show_last、文字與字元、互相衝突的標題）；`alertcondition`、`bgcolor`、`hline`、plot 代號與 `fill`；以及在函式鏈深處丟出的執行期錯誤（`runtime.error`、`str.substring`、`array.set`，錯誤文字帶呼叫框）；用 `fuzz-phase23.mjs --generator gen-phase7.mjs` 執行 |
| `gen-phase8.mjs` | M2 第 8 階段（前端一致）的語法產生器：約兩成腳本先放一段 `gen-phase7.mjs` 腳本的本體，再加上 `indicator()` 的每個引數（位置與具名、常數運算式、少數錯誤型別或名稱）；每種 `input.*` 與 `input()`（常數與計算的預設值、選項、`active`、放在函式與 `?:` 裡）；日曆（`dayofmonth`、`hour(time, 時區)`、各種寫法的 `timestamp()`、`time_tradingday`）、`timeframe.*`、`syminfo.*`、`session.*`、`chart.*`、`log.*`、`max_bars_back()`；`plot()` 的全部選項、不是字面值的標題、`display` 的加減；重複宣告的函式（覆載）、帶限定詞的參數、多型別方法；先前階段不支援的寫法（任意運算式的 `for … in`、迴圈當值、對走訪中的陣列寫入、轉交元組的函式、具名引數、`barcolor`、漸層填色、`ta.pivot_point_levels`、有種子的 `math.random`、帶條件的 `once`、與內建同名的變數與參數、`barstate.*` 的歷史、標籤陣列、集合與標籤上的自訂方法、從分支回傳字串／顏色／集合的函式、`f(x)[1]` 這種物件結果的歷史參照、覆載與特化函式裡的執行期錯誤）；約三分之一的腳本放一行 TradingView 型別檢查會拒絕（或可能拒絕）的敘述，兩個引擎的錯誤文字與位置必須相同；用 `fuzz-phase23.mjs --generator gen-phase8.mjs` 執行 |
| `type-fuzz.mjs` | 型別破壞對照：取 `testdata/` 中 Rust 引擎能編譯（或以相同錯誤拒絕）的 v6 腳本，隨機換掉字面值的型別、刪除／重複／對調引數、改型別標註、運算子或名稱、增減歷史參照、插入一行 `gen-phase8.mjs` 的錯誤敘述，兩個引擎在幾根 K 棒上必須給出相同的模型，或文字與位置都相同的錯誤。`--generator gen-m6.mjs` 改為破壞某個產生器的 300 支腳本（`gen-m6.mjs` 的連同函式庫） |
| `timestamp-vectors.mjs` | 隨機組出的日期字串，Node 的 `Date.parse` 與 Rust 的移植（`pine-std/src/timestamp.rs`）逐一比對（需先建置 `pine-std` 的 `timestamp` 範例） |
| `pin-cases.mjs` | 把片段檔（`pine-host/tests/phase8-cases.txt`）在 JavaScript 引擎的結果固定成 `phase8-cases.json`，供 `pine-host/tests/phase8.rs` 重播 |
| `stocks-phase7.mjs` | 第 7 階段在真實 K 棒上的對照：五支固定的輸出腳本（均線交叉訊號、轉折點標籤、標記與背景與填色、大量標籤的收集、最後一根的標籤）在 testdata 每個代號與週期各一份擷取檔上，兩個引擎比對原始 plots、整個模型（標籤順序與每個欄位）與通知主機算出的 `ScreenResult` |
| `stocks-phase6.mjs` | 第 6 階段在真實 K 棒上的對照：五支固定的 `ta.*` 腳本（均線、震盪、波動、極值、事件）在 testdata 每個代號與週期各一份 TradingView 擷取檔（2330、2317、2412、2454、6488、0050 的日 K，週、月與分鐘 K）上，兩個引擎逐位元比對；也可另外指定腳本 |
| `gen-phase23.mjs`、`fuzz-phase23.mjs` | M2 第 2、3 階段（歷史參照、`var`、流程控制）的語法產生器與大量對照；`--generator gen-phase1.mjs` 可用同一套對照重跑第 1 階段；JavaScript 迴圈超過 500 毫秒的執行算「無法比較」，不算不同 |
| `corpus-phase1.mjs` | `testdata/*.pine` 中 Rust 前端支援的 v6 腳本，用各自擷取的 K 棒對照 |
| `schedule-phase1.mjs` | L3：比對轉譯後 JavaScript 與 Rust IR 提前計算的內建函式呼叫順序 |
| `bench-phase1.mjs` | 一支較重的第 1 階段腳本在 7,859 根日 K 上，兩個引擎的執行時間 |
| `server-runtime.cjs` | 伺服器版的 JavaScript 引擎：`web/dist/pine-runtime.js` 套上 `web/src/pine-server-runtime.ts` 的修改（正式的腳本通知跑的就是它），各比對工具的 `--runtime server` |
| `columns.cjs` | 把 K 棒陣列轉成 Rust `pine-host` 收的欄位式（`{count, columns, forming?}`，base64 的 64 位元浮點數） |
| `market.cjs` | 合成的台股行情：每個交易日的一分鐘 K 依本站規則聚合成各週期（含幾日、幾週、幾月），含停牌、假日、還沒走完的週月；`answers()` 對同一個 `read` 給兩個引擎同樣的回答。帶設定的代號（還原、延長時段、平均 K、Renko、Kagi、新價線、點數圖）用網站自己的 `web/src/pine-tickers.ts`、`pine-periods.ts` 算。`since`、`future` 讓日 K 從某一天開始、行事曆排到之後第幾天（幾週、幾月一根要從年初數起）。`until`＝那個時刻的行情：最後一分鐘走到一半、還沒走完的 K 棒帶 `forming` |
| `gen-m3a.mjs`、`fuzz-m3.mjs` | M3 的 A 期（頂層的 `request.security`）的語法產生器與大量對照：一到四個請求點、前後最多 30 句含 `var` 計數器與輔助函式；參考是伺服器版；每支 Rust 跑兩次（預設與 `--keep-calls`），另外比對讀取的集合。代號資料與行事曆年份 JavaScript 工作程式會留到下一支，要一起比時加 `--recycle 1`（每支換新的）；`--limit 64` 用較大的請求上限 |
| `gen-order.mjs` | 接在 `gen-phase6.mjs` 腳本後面的句子（第 7、8 階段與 M3 的產生器也因此有）：會寫入陣列的函式放在 `ta` 呼叫左邊、有累計狀態的內建變數放在 `else if` 裡（DESIGN-M3.md R36、R39）。亂數獨立，舊種子原本的內容不變 |
| `gen-history.mjs` | 接在 `gen-phase5.mjs`、`gen-phase6.mjs` 腳本後面的句子（第 7、8 階段與 M3 的產生器也因此有）：傳回字串、顏色、標籤、物件、陣列的呼叫的 `[1]`（DESIGN.md §4 T167，引擎 65b48543）。亂數獨立 |
| `gen-scopes.mjs` | 同樣接在後面的句子：兩個同名變數的 `for … in`（T171）、名稱與命名空間相同的變數旁邊的內建成員（T148）、`time`、`dayofweek` 等當函式、分支、切換、迴圈與元組的值（T149）、`for` 界限裡會累計的函式（T173）。亂數獨立 |
| `grid-m3.mjs` | 矩陣：一條規則乘上它可能遇到的每一種東西，每支腳本只差一處（3,275 支；七組：計畫、合併、具名引數、`ta.*` 的引數、位置、請求後方的呼叫、型別）。寫進一個資料夾，再用 `fuzz-m3.mjs --dir`、`slices-m3.mjs --dir` 對照。隨機產生的腳本很少碰到這些組合；要一起看「相同錯誤」的數目，否則整組都是同一個編譯錯誤也會算相同 |
| `gen-m3b.mjs` | M3 的 B 期（`request.security` 在函式、區塊、迴圈、切換、延遲求值的運算元……，傳回數字、布林、文字、顏色與元組）的語法產生器：第一個請求點輪流走過所有位置 × 型別，`--stats` 印出各組合出現幾次；給 `fuzz-m3.mjs`、`slices-m3.mjs` 的 `--generator` 用 |
| `gen-m3c.mjs` | M3 的規則所需範圍（請求裡的請求、物件與集合當值、`calc_bars_count`、時鐘、表格；DESIGN-M3.md §M14）的語法產生器：五個主題的五十種寫法輪流當主角，再隨機帶上一兩種；`--stats` 印出各寫法出現幾次 |
| `gen-m3c-dense.mjs` | 同一範圍的密集版：每支只有 4～8 個變數、函式、區塊、切換、迴圈、元組或物件，每一個都用前面的東西組成，一半是請求；變數名稱刻意只用幾個（每個函式都是 `a`、`b`、`c`、`d`），因為「需要哪些請求」是看名稱決定的（R51）。用 `--charts 60:40,1D:25` 執行。主產生器兩千支找不到的錯，它幾百支就找到 |
| `gen-m3d.mjs` | M3 的 D 期（帶設定的代號與價格圖、`barmerge.gaps_on`、`request.security_lower_tf()`、`dynamic_requests = false`；DESIGN-M3.md §M15）的語法產生器：偶數號是這四個主題輪流當主角的新腳本，奇數號把 `gen-m3a`、`b`、`c`、`c-dense` 的腳本改寫（換代號、換留空與預看、把請求換成陣列）；`--stats` 印出各寫法出現幾次 |
| `grid-m3d.mjs` | D 期的矩陣（4,883 支；五組：代號 × 週期 × 留空與預看、請求的周圍、K 棒裡的 K 棒、固定的請求、計算出來的引數），用法同 `grid-m3.mjs`。圖要用 `1D:30`（有停牌與不完整的月）、`60:40`、`1W:8` |
| `gen-m4a.mjs` | M4 第一部分（畫圖物件、輸出、語言核心的零星項目；DESIGN.md §1.12.2a、§4.13）的語法產生器：偶數號輪流以線、框、標籤（各 22 種來源：變數、`var`、欄位、陣列元素、歷史、na、已刪除、已回收、參數、對照表、矩陣、函式結果……）、其他畫圖（12 種）、輸出（12 種）、核心（33 種）當主角；奇數號把 `gen-m3a`、`b`、`c`、`c-dense`、`d`、`gen-phase5`、`6`、`7` 的腳本加進畫圖與核心的句子。`--stats` 印出各寫法出現幾次；用 `fuzz-m3.mjs --generator gen-m4a.mjs` 執行 |
| `grid-m4a.mjs` | M4 的矩陣（7,381 支；五組：`methods` 4,200 支，每個函式 × 方法／函式／具名引數 × 來源；`create` 662 支，建構函式每個引數 × 每種值 × 座標或座標點；`counts` 280 支，上限 × 建立與刪除的方式；`outputs` 179 支；`core` 2,060 支），用法同 `grid-m3.mjs` |
| `events.cjs` | 假的資料集，回答 `events`、`seed` 的讀取，以及 `FUND:`、`ECONOMICS:` 代號的 K 棒與商品資料（`market.cjs` 的 `answers()` 第三個參數）：內容只由名稱決定；有缺漏、同一天兩筆、沒有交易的日子、圖以外的日子、空集合，名稱含 `E404`、`E422`、`E500`、`EMPTY`、`DENSE`、`NULLS`、`OUTSIDE`、`FIRST` 的各是指定的一種 |
| `gen-m4b.mjs` | M4 第二部分（財報、股利、盈餘、分割、匯率、總體經濟、`request.seed()`、`currency =`、`FUND:`／`ECONOMICS:`；DESIGN-M3.md §M16）的語法產生器：偶數號輪流以十三種主題、84 種寫法之一為主，奇數號在 M3 各期與 `gen-m4a.mjs` 的腳本裡插入資料請求；`--stats` 統計次數 |
| `grid-m4b.mjs` | M4 第二部分的矩陣（11,044 支；八組：`data` 每種請求 × 資料情況 × 留空與預看 × 所在的 K 棒；`written` 每個引數的寫法與次序；`place` 每種位置；`prices` 換算幣別；`tickers` 兩種代號；`order` 誰先誰後、誰因誰而問、40 個上限；`effects` 會寫入的引數；`seeds`） |
| `libraries.cjs` | 腳本與它引用的函式庫寫成一份文字：腳本後面接 `//=== library 作者/名稱/版本` 與原始碼（`//=== null` 表示沒有原始碼）。`engine-oracle.cjs` 只把腳本送給引擎，`library` 的讀取由後面那幾份回答，其次是網站內建的四個與 `testdata/` 的兩個，再沒有就是網站的 404 |
| `gen-m6.mjs` | M6（函式庫、`indicator(timeframe=)`、`request.footprint()` 與零星項目；DESIGN.md §1.17～1.19、§4.16）的語法產生器：函式庫與使用它的腳本成對。26 種可匯出的東西（各種函式、多載、方法、型別、列舉、請求、畫圖……）× 26 種使用的位置輪流當主角，一到三個函式庫、六成會互相引用；每四支有一支是把以前產生器（`m3a`、`m3b`、`m4a`、`m4b`、`phase5`、`m5`）腳本裡的函式、方法、型別、列舉搬進一層或兩層函式庫。`--stats` 印出各寫法出現幾次；用 `fuzz-m3.mjs --generator gen-m6.mjs` 執行 |
| `gen-rules.mjs` | 專門測請求檢查（`front/rules.rs`）的小腳本：層層呼叫的函式、互相指派的變數、迴圈裡與函式裡的請求、經過函式的 `calc_bars_count`、藏在幾層函式裡的畫圖、函式庫的匯出函式。將近一半以網站的錯誤結束，測的是「幾個錯誤裡報哪一個」 |
| `bench-compile.mjs` | 大腳本（約 200 KB、150 個層層呼叫的函式、30 個請求、互相指派的變數）的編譯時間，`--rust-host 舊,新` 輪流量；第一個是基準，慢過 `--limit`（預設 1.1 倍）就以結束碼 1 結束。`bench-m3.mjs` 的腳本太小，看不出每條路徑重走的檢查 |
| `grid-m6.mjs` | M6 的矩陣（12,541 支；十組：`places` 匯出的每一種東西 × 使用的每一種位置 × 一層與兩層；`values` 內建值、函式、型別、物件、列舉本身 × 函式庫裡每一種位置；`names` 同名；`limits` 不可匯出、不可引用的錯誤；`study` 週期 × 留空 × 輸出；`footprint` 引數 × 讀法 × 位置；`while` 迴圈條件的請求 × 迴圈是敘述、值或在值裡；`ahead` 只在請求的週期失敗的敘述 × 請求的位置 × 運算元；`receivers` 方法宣告的型別 × 呼叫它的東西；`returns` 留在原處的引數裡的歷史 × 呼叫 × 函式裡的位置），用法同 `grid-m3.mjs` |
| `grid-m7.mjs` | M7 的矩陣（17 組：`tuples`、`branches`、`arguments`、`methods`、`constants`、`fields`、`shadows`、`getters`、`unnamed`、`past`、`defaults`、`loops`、`enums` 比編譯錯誤與名稱、歷史的讀法；`blocks` 有值的 `if`／`switch`／迴圈 × 放的位置 × 分支的寫法；`firsts` `var` 的初始值；`ends` 函式最後的式子 × 裡面有歷史或狀態的部分；`overlaps` 和集合的方法同名的自訂方法 × 它收的型別與引數 × 呼叫哪個內建方法 × 位置），用法同 `grid-m3.mjs`，一次只寫一組：`node grid-m7.mjs <資料夾> <組>` |
| `grid-m8.mjs` | 加速期的矩陣（三組：`same` 28 種函式 × 兩個呼叫點的位置 × 引數，後一次可能直接取前一次的值（`same.rs`）；`nested` 藏在別的函式裡的呼叫；`checks` 沒有人用它的值的 `ta.*` × 長度 × 來源（`fallible.rs`）），用法同 `grid-m3.mjs`；`fuzz-m3.mjs` 每支都跑預設與 `--keep-calls`（全部照跑）兩種 |
| `reuse.mjs` | 同一個程序連續跑多檔（沿用編譯結果，DESIGN.md §2.12.6）對每檔一個新程序：每支腳本跑四次（甲股日 K、乙股日 K、甲股 60 分、再一次甲股日 K），線、模型、記錄、錯誤、篩選結果、讀取的先後都要逐字相同。來源：`gen:<產生器>:<種子>:<數量>`、`cases:<案例檔>`、`dir:<資料夾>`、`corpus:<份>:<共幾份>` |
| `pin-page.mjs` | 釘選個股頁會聽到的全部回應（`prepare`、帶全部輸入值與屬性的執行、警告、提醒、記錄、各種 `context`）給 `pine-host/tests/page.rs`：`node pin-page.mjs pine-rs/pine-host/tests/page-cases.txt`。案例第二行 `// @ …` 可指定週期、未收 K 棒、平均 K、可見範圍、改參數、即時圖（`live`：同一根再送一次、變動、收盤、新的一根、一次兩根，行情跟著時間走）、回放（`replay`：多一根、多兩根） |
| `going.mjs` | 連續更新的比對：即時（盤中變動、回落、收盤、新的一根、跳過一天、一次收兩根、歷史被修正、只有別檔變）或回放，每一筆更新之後兩個引擎的圖、記錄、警告、提醒、脈絡與順序都要相同：`node going.mjs live|replay --exe <主機> [--runtime <pine-runtime.js>] [--tf 1D] [--plan day|minute|evening] [--part i/n] [--patches] testdata:<正規式> templates cases:<檔>`。`--patches`：引擎只說哪裡變了，由網頁的程式合併後再比（`NODE_OPTIONS=--experimental-strip-types`）。`LAST=1` 列出每一筆的最後兩個值，`TRACE=1` 列出讀取 |
| `build-wasm.mjs` | 把引擎編成瀏覽器用的 `.wasm`（`pine-wasm`，DESIGN.md §2.13）並印出原始、gzip、brotli 大小：`node build-wasm.mjs [輸出檔] [-j 執行緒]`。只需要 `rustup target add wasm32-unknown-unknown`。任何工具的 `--rust-host` 都可以直接給 `.wasm`：引擎在同一個 Node 執行緒裡跑，讀取要當場回答（`engine-oracle.cjs` 就是），逾時不能中斷它 |
| `value-blocks.mjs` | 用 TradingView 跑過的 `testdata/pine-tv-taiwan-value-blocks-20261226.json`（成對的線要相同、最後一根的值、錯誤的位置）檢查任一個引擎：`--rust-host <執行檔>` 或 `--js server` |
| `typed-na.mjs` | 產生器共用：把沒有寫型別的 `x = na` 補上型別（TradingView 是 CE10097），每十支留一支不補，讓兩個引擎比那個錯誤 |
| `zones.mjs` | 把 Node 的 `Intl` 裡每個時區 1890～2040 年的時差寫成 `pine-vm/src/zones.txt`；`--check` 檢查這個 Node 給的是否還相同 |
| `slices-m3.mjs` | L3：JavaScript 引擎為每個請求編譯的程式（沿第一條呼叫路徑的切片、單獨執行的運算元、時間元組）與 Rust 的逐句比對，並比對用的是哪一種、運算元是否每個週期都執行（R40）。巢狀的請求也比：它所在的、與路徑經過的運算元都算數；`request.security_lower_tf()` 與 `dynamic_requests = false` 也比。座標點（`chart.point.now()`）與畫圖物件的方法（`x.get_y1()`）在 JavaScript 文字裡是就地呼叫，兩邊沒有共同的順序，所以比每個函式各呼叫了哪些、幾次（輸出的 `places` 是有這種呼叫的程式與函式數） |
| `corpus-m3.mjs` | `testdata/*.pine` 中有任何 `request.*`（或 `future_*`）的 v6 腳本，兩個引擎在合成行情與假資料集上對照，並列出不支援的原因；兩個引擎的 `timenow` 都是最後一天的傍晚 |
| `bench-m3.mjs` | 請求的速度：1／2／4 個請求點 × 0／8／26 個輔助函式呼叫 × 四種週期，時間拆成等資料、讀取、切片、圖表、編譯、模型；`--rule` 改用形狀像規則的腳本（八個請求點：頂層 2、函式 3、`if` 3），`--nested` 改用規則真正的形狀（一分鐘的請求裡再請求 5 分、15 分、日，三個日線請求，一個傳回物件、視窗 200 根的 240 分請求，一張表格），切片時間再依深度拆開；`--window <根數>` 讓 1、5、15 分的請求帶 `calc_bars_count`；`--days` 限制圖表的日數，`--minutes` 限制一分鐘的根數（圖表可以比分鐘資料長，和網站一樣），`--print` 只印出腳本 |
| `pin-m3.mjs` | 把 `pine-host/tests/` 的案例檔（`m3a`、`m3b`、`m3c`、`m3d`、`m3-review`（審查 B 期時手寫）、`m3-tv`（TradingView 核對過）`-cases.txt`）在 JavaScript 引擎的結果、表格、讀取與回答固定成同名的 `.json`，供 `pine-host/tests/m3a.rs` 重播；兩個引擎的 `timenow` 都是最後一天的傍晚。`m3d`、`m3d-review`（審查 D 期時手寫）要加 `--long`（行情有完整的兩年，讀取的範圍也算進回答的鍵）；`m4a`（檔名以 `m4` 開頭的）另外固定模型裡的標籤、線、框、填色、折線與表格 |
| `tostring-vectors.mjs` | JavaScript `String(x)` 與 `pine_num::js::number_to_string` 逐值比對（需先建置 `pine-num` 的 `js_tostring` 範例） |

## 不用瀏覽器重播探測

瀏覽器版（`scripts/pine-v6-reports.mjs` → `pine-v6-probe.cjs`）只有 `executeChart()` 這一步需要 Playwright＋Chromium：它把 `pine-runtime.js` 放進沙箱 iframe 的 Web Worker 執行。`node-engine.cjs` 把同一份 `pine-runtime.js` 放進 `node:worker_threads` 的 Worker，主機這一側（回答讀取、收集模型、組成結果）逐行照抄瀏覽器版，所以探測腳本完全不用改。

為了和瀏覽器的 Worker 一致，Worker 的前置程式碼另外做了這些事：

- `self`、`postMessage`、`onmessage`、`addEventListener('message')`（重播時鐘用）。
- `fetch` 一律失敗、移除 `WebSocket`／`EventSource`：沙箱的 `connect-src 'none'` 本來就禁止網路。
- 未處理的 Promise 拒絕不讓 Worker 結束（瀏覽器只在主控台記一筆）。
- Worker 的環境變數是空的（瀏覽器沒有 `process.env`），主控台輸出丟棄（`--engine-console` 可看）。

```sh
# 單一探測（輸出到暫存目錄，不要寫進 reports/）
node pine-rs/tools/headless.cjs scripts/pine-v6-probe.cjs web/dist/pine-preview \
  testdata/pine-tv-taiwan-v6-math-20261203.json <暫存目錄>/pine-v6-probe-math.json

# Pine Logs 探測
node pine-rs/tools/headless.cjs scripts/pine-v6-logs.cjs web/dist/pine-preview \
  testdata/pine-tv-taiwan-v6-logs-20261204.json <暫存目錄>/pine-v6-logs-logs.json

# 全部探測依序重播，並與 reports/ 比對（摘要寫在 <暫存目錄>/summary.json）
# --kinds 預設 probe,logs，可加 realtime；--only 用主題的正規式篩選
node pine-rs/tools/probe-headless.cjs --out <暫存目錄> --kinds probe,logs,realtime

# 只比對已產生的報告
node pine-rs/tools/probe-headless.cjs --out <暫存目錄> --compare-only

# 同時記下每次執行的完整對話，供 Rust 引擎重播
node pine-rs/tools/probe-headless.cjs --out <暫存目錄> --only '^math$' --transcript <紀錄目錄> [--transcript-gzip]

# 改用 Rust 引擎（pine-host 尚未完成時會明確失敗）
node pine-rs/tools/probe-headless.cjs --out <暫存目錄> --engine rust --rust-host pine-rs/target/release/pine-host.exe

# 用 JavaScript 替身走一遍 rust 路徑，驗證 ndjson 協定不會遺失資訊
node pine-rs/tools/probe-headless.cjs --out <暫存目錄> --engine rust --rust-host pine-rs/tools/js-pine-host.cjs
```

`headless.cjs` 的選項放在腳本名稱前面：`--engine js|rust`、`--rust-host <exe>`、`--runtime <pine-runtime.js>`、`--transcript <目錄>`、`--transcript-name <名稱>`、`--transcript-gzip`、`--engine-console`。也可以用環境變數 `PINE_ENGINE`、`PINE_RUST_HOST`、`PINE_RUNTIME`、`PINE_TRANSCRIPT_DIR`、`PINE_TRANSCRIPT_NAME`、`PINE_TRANSCRIPT_GZIP=1`、`PINE_ENGINE_CONSOLE=1`。腳本會匯入 `web/src/*.ts`，`headless.cjs` 會自動加上 `--experimental-strip-types` 重新啟動自己。

在程式裡直接用：

```js
const {withPineEngine, executeChart} = require('./pine-rs/tools/node-engine.cjs')
await withPineEngine('web/dist/pine-preview', async (page, hash) => {
  const run = await executeChart(page, source, bars, market, false, titles, feeds, events, 'static', {}, [],
    {fullDiagnostic: true, calendars, transcript: '<紀錄目錄>'})
}, {engine: 'js'})   // 或 {engine: 'rust', rustHost: '<pine-host 執行檔>'}
```

`withPineEngine` 給 `run` 的 `hash`：`js` 是 `pine-runtime.js` 的 sha256，`rust` 是 `pine-host` 執行檔的 sha256；報告的 `runtime_sha256` 就是它，比對時忽略這一欄。

### 實測結果（2026-12-21，預覽版引擎 `b71af68e…`，與 `reports/` 相同）

| 種類 | 探測數 | 與已提交報告完全相同（`runtime_sha256` 以外） |
| --- | --- | --- |
| 逐列探測（`pine-v6-probe-*`） | 45 | 45 |
| Pine Logs（`pine-v6-logs-*`） | 12 個證據檔、11 份報告 | 11；`pine-tv-taiwan-v6-future-events-20261207.json` 沒有 `bars`，`pine-v6-logs.cjs` 在用到引擎之前就停止（瀏覽器版一樣），已提交的報告來自 20261204 那份 |
| 即時一分鐘（`pine-v6-realtime-*`） | 1 | 1 |

- 依序全部重播（無瀏覽器、JavaScript 引擎）：708 秒，其中 `time-functions` 一個就 323 秒。
- 同一台機器上瀏覽器版與無瀏覽器版：`math` 15.4 秒對 4.4 秒、`chart-state` 172.5 秒對 27.0 秒。
- 走 Rust 路徑的 JavaScript 替身（`js-pine-host.cjs`，經 ndjson）：同樣 57／58 相同，862 秒。
- 舊的重播腳本也能用 `headless.cjs` 跑（例如 `scripts/pine-taiwan-boolean.cjs`，除了需要網站資料參數的欄位外與已提交報告相同）。

## 主機與引擎之間的訊息協定

以下是 `web/src/pine-worker.ts`（引擎）與 `web/tests/browser/pine-test-browser.cjs`、`web/src/pine-screen-host.ts`（主機）實際交換的訊息。Rust `pine-host` 只要說同樣的訊息，就能放在 Worker 的位置。

### 傳輸

- **JavaScript 引擎**：`worker.postMessage(訊息)`／`worker.on('message')`，以結構化複製傳遞（保留 `NaN`、`±Infinity`、`-0`、`undefined`）。
- **Rust `pine-host`**：一個執行一個子程序。主機寫到 stdin、引擎寫到 stdout，每行一個 JSON 物件（UTF-8，`\n` 結尾）。JSON 表達不了的數值寫成 `{"$num":"NaN"}`、`{"$num":"Infinity"}`、`{"$num":"-Infinity"}`、`{"$num":"-0"}`；值為 `undefined` 的物件欄位省略；**陣列裡的 `undefined` 寫成 `{"$undef":true}`**（JSON 會把它變成 `null`）。後者是必要的：引擎讀 `events` 時 `args` 是 `[種類, 代號, 欄位, undefined]`，主機用 `===` 比對期間，變成 `null` 就找不到資料（實測 `events`、`missing-data` 兩個探測因此失敗，加上標記後相同）。Rust 主機在 `args` 結尾的缺值也可以直接不寫。stderr 只放診斷文字，主機原樣轉到自己的 stderr。主機結束時關閉 stdin，引擎應自行結束（兩秒後仍在就強制結束）。
- 引擎在 stdout 印出非 JSON 的一行、或在完成前結束，主機都視為 `fatal`。

### 處理順序

- `prepare`、`execute`、`context`、`screener`、`update`、`bars`、`range` 依收到的順序一個一個處理（前一個的非同步工作，例如匯入程式庫，做完才處理下一個）。
- `data`（讀取的答覆）不排隊，收到就交給等待中的讀取。執行中會有多個讀取同時等待答覆，答覆的順序不一定。
- 一次靜態執行可能為了補齊資料（`request.*`、行事曆）重算整段歷史好幾次；只有最後一次的結果會送出 `logs`、`model`、`done`。

### 主機 → 引擎

| `kind` | 欄位 | 說明 |
| --- | --- | --- |
| `prepare` | `id`、`source`、`instanceId` | 剖析腳本。以 `reply`（同一個 `id`）回覆 `value`＝`{language, inputs, props?, meta, reactsToViewport, token:null}`，失敗時回覆 `error`（字串；編譯錯誤含「第 N 行，第 M 欄：」）。準備時只會讀 `library`。 |
| `execute` | `source`、`instanceId`、`request`、`replayAt?` | 開始執行（不回 `reply`）。會重新剖析 `source`（所以 `library` 會再讀一次）。`request` 見下。`replayAt` 只給瀏覽器的重播時鐘用。 |
| `data` | `id`，加上 `value`，或 `error`（字串）與 `status?`（數字） | 回答引擎的 `read`。 |
| `context` | `id`、`select`（如 `['strategy','trades']`、`['plots']`） | 以 `reply` 回覆執行內容的快照 `{language, phase, barIndex, meta, plots?, variables, strategy?, trades?, warnings}`（只含 `select` 列出的部分），尚未執行時為 `null`。 |
| `screener` | `id` | 以 `reply` 回覆 `{plots:[{id,title,screener}], alerts:[{id,title,bar,value,previous?}]}`（伺服器選股用）。 |
| `update` | `inputs`、`props?` | 合併參數後重算，之後再送 `model`、`done`。 |
| `bars` | `bars`、`reason`（測試主機送 `update`；另有 `backfill`、`complete`、`secondary`）、`replayAt?` | 換上新的整段 K 棒（即時模式的每一筆），之後再送 `model`。`backfill`、`complete` 會清掉保留的 `request` 結果。 |
| `range` | `range`（`{left,right}` 毫秒） | 可見範圍改變。 |

瀏覽器沙箱另有兩則不進引擎的訊息：沙箱建好 Worker 後回 `{kind:'connected'}`，主機結束時送 `{kind:'dispose'}` 讓沙箱終止 Worker。Rust 主機用關閉 stdin 代替 `dispose`。

`execute.request` 的欄位：

| 欄位 | 說明 |
| --- | --- |
| `mode` | `'static'`（算完整段歷史，最後送 `done`）或 `'live'`（之後還會收到 `bars`） |
| `bars` | 圖表的 K 棒：`{time, open, high, low, close, volume, closeTime?, forming?}`，時間為開盤時刻的 epoch 毫秒；缺值為 `null` |
| `market` | `{symbol, timeframe, session?, symbolInfo}`；`symbolInfo` 是 `syminfo.*` 的來源（`ticker`、`tickerid`、`prefix`、`root`、`description`、`type`、`currency`、`timezone`、`session`、`session_extended`、`pricescale`、`minmove`、`mintick`、`pointvalue`、`mincontract`、`country`、`volumetype`、`timeframes`…） |
| `props` | 宣告屬性的覆寫（策略的 `initial_capital` 等），探測一律 `{}` |
| `inputs` | 以參數標題為鍵的覆寫值，可省略 |
| `now` | 只有 Rust 用：`timenow` 的毫秒值，可省略（用收到訊息的時間）。JavaScript 引擎看電腦時鐘；對照工具用 `engine-oracle.cjs` 的 `now` 選項讓兩邊相同 |
| `requestLimit` | `40` 或 `64`（v6 才接受 64），預設 40 |
| `chartTheme` | `'light'` 或 `'dark'`（預設），決定 `chart.bg_color`、`chart.fg_color` |
| `historyState` | `'backfill'` 時先不執行，回 `{kind:'deferred'}`，等 `bars` 的 `complete` |
| `visibleRange` | `{left,right}`，可省略 |

### 引擎 → 主機

| `kind` | 欄位 | 說明 |
| --- | --- | --- |
| `read` | `id`、`resource`、`args` | 向主機要資料，等同一個 `id` 的 `data`。`id` 在同一個引擎裡由 1 起遞增。 |
| `logs` | `value`：`[{level:'log'｜'warn'｜'error', text}]`、`replace?:true` | Pine Logs。整段重算的第一批帶 `replace:true`（即使是空陣列），表示取代先前的紀錄；即時新增的不帶。總是在同一次結果的 `model` 之前。 |
| `warning` | `value`：`{message, method?, bar}` | 執行警告。 |
| `alert` | `value`：`{id, message, title?, time, barIndex, freq?}` | `alert()`／`alertcondition()` 在即時 K 棒觸發。在該次 `model` 之後送出。 |
| `model` | `value`：圖表模型 | 每次（重新）計算的完整結果，見下。 |
| `done` | — | 靜態執行完成（在 `model` 之後）。 |
| `error` | `message` | 執行期錯誤或編譯錯誤（沒有 `id` 的指令出錯也用它）。主機視為診斷結束。 |
| `reply` | `id`，加上 `value` 或 `error` | 回覆 `prepare`、`context`、`screener`。 |
| `deferred` | — | `historyState:'backfill'` 的執行已延後。 |

沙箱在 Worker 無法啟動或拋出未捕捉的錯誤時另外送 `{kind:'fatal', message}`；Node 版把 Worker 的 `error`、意外結束，Rust 版把子程序無法啟動、意外結束、輸出不是 JSON，都轉成同樣的 `fatal`。

`model.value` 的頂層欄位（實測）：`id`、`title`、`overlay`、`paneHint`、`series`、`fills`、`backgrounds`、`priceLines`、`lines`、`boxes`、`labels`、`polylines`、`linefills`、`tables`、`inputs`、`inputValues`、`precision`、`format`、`props`、`propValues`、`anchorTime`，有 `barcolor()` 時另有 `barColors`。`series[]` 每項為 `{id, title, paneId, kind, points:[{time, value, color?}], style:{color,…}, visible, display}`，`plotcandle`／`plotbar` 另有 `bars`、`barColors`。主機會讀的有：`series`、`lines`、`boxes`、`linefills`、`polylines`、`labels`、`tables`、`fills`（`{fromSeriesId, toSeriesId, color, colors?}`）、`backgrounds`（`{from, to, color}`）、`barColors`（`{time, color}`）、`priceLines`（`hline`：`{title, price, color, width, lineStyle}`）、`anchorTime`、`inputs`、`inputValues`、`format`。`points` 的時間已經是畫的位置（`offset` 已套用，超出最後一根的時間由交易行事曆推算）。

### `read` 的資源

| `resource` | `args` | 應答的 `value` | 失敗時 |
| --- | --- | --- | --- |
| `calendar` | `[年]`（數字） | 該年每天 `[{date:'YYYY-MM-DD', open:true｜false｜null, multi_day_open?}]` | `error`；繪圖時鐘會當作空陣列 |
| `library` | `[作者, 名稱, 版本]` | 函式庫原始碼字串；`null` 也是找不到 | `error`（執行就以這段文字結束） |
| `bars` | `[代號, 週期, 範圍]`，範圍 `{from?, to?, limit?, session?, …}` | K 棒陣列，同 `execute.request.bars` 的形狀；先依 `from`／`to`（含）篩選，再取最後 `limit` 根。Rust `pine-host` 也收欄位式 `{count, columns:{time, closeTime, open, high, low, close, volume}, forming?}`（`columns.cjs`；`execute.request.bars` 亦同） | `error`＋`status`；`404` 時引擎改寫成 `Invalid symbol: …` |
| `symbol` | `[代號]` | 該代號的 `symbolInfo` | `error`＋`status` |
| `events` | `[種類, 代號, 欄位, 期間]` | `request.financial`／`dividends`／`earnings`／`splits`／`economic` 等的資料集 | `error`＋`status` |
| `footprints` | `[代號, 週期, 範圍]`，範圍 `{from, to, limit, ticksPerRow}` | `[{openTime, levels:[{price, buyVolume, sellVolume}]}]`，只有查得到的 K 棒 | `error`（引擎當作全部沒有資料） |
| `seed` | `[來源, 代號]` | Pine Seeds K 棒 `[{openTime, closeTime, open, high, low, close, volume, availableAt}]` | `error`＋`status`（`404` 且可忽略時當作空的） |

瀏覽器測試主機（`node-engine.cjs` 照抄）只用測試資料回答；資料裡沒有的讀取回 `{error:'測試行情未提供此外部資源 (…)'}`，並把這次執行標成 `fixture-data`。伺服器主機（`pine-screen-host.ts`）則從網站 API 讀。

### 一次靜態執行的實際順序

`security` 探測（`request.security` 取週線與日線）的紀錄，節錄：

```
in  {kind:'prepare', id:1, source, instanceId:'corpus'}
out {kind:'reply', id:1, value:{language:'pine', inputs:[…], props:[…], meta:{…}, reactsToViewport, token:null}}
in  {kind:'execute', source, instanceId:'corpus', request:{mode:'static', bars:[…], market:{symbol, session, timeframe, symbolInfo}, props:{}}}
out {kind:'read', id:1, resource:'bars', args:['TWSE_DLY:2330','W',{to:1798694700000, limit:44285}]}
in  {kind:'data', id:1, value:[{time, open, high, low, close, volume, closeTime}, …]}
out {kind:'read', id:3, resource:'bars', args:['TWSE_DLY:2330','W',{to:778726799999, limit:1}]}
in  {kind:'data', id:3, value:[]}
…（共 14 個讀取）
out {kind:'logs', value:[], replace:true}
out {kind:'model', value:{id, title, series:[…], lines:[…], …}}
out {kind:'done'}
```

有 `import` 的腳本在 `reply` 之前、以及 `execute` 之後各讀一次 `library`。策略在 `done` 之後由主機送 `{kind:'context', id:2, select:['strategy','trades']}`，引擎以 `{kind:'reply', id:2, value:{strategy, trades:[…]}}` 回覆。

### 對話紀錄（transcript）

`--transcript <目錄>` 讓每次 `executeChart()` 寫一個 `<名稱>-<序號>.ndjson`（`--transcript-gzip` 則為 `.ndjson.gz`；`probe-headless.cjs` 以報告名稱當名稱，例如 `pine-v6-probe-security-003.ndjson.gz` 是該探測的第三個擷取），格式與 `capture-engine.cjs` 相同：每行 `{"dir":"in"|"out","m":訊息}`，`in` 是主機給引擎、`out` 是引擎給主機，數值與 `undefined` 的寫法同上（`capture-engine.cjs` 把 `-0` 寫成 `0`、陣列裡的 `undefined` 寫成 `null`，這裡分別寫成 `{"$num":"-0"}`、`{"$undef":true}`）。內容包括 `prepare`、`execute`（含全部 K 棒）、每個 `read` 與主機的 `data`、`logs`、`model`、`done`，正是 Rust 引擎重播需要的輸入與 JavaScript 引擎的答案。沙箱自己產生的 `connected`、`fatal`、`dispose` 不記。`node-engine.cjs` 的 `readTranscript(檔案)` 可讀回。

## M2 第 0～4 階段的對照（Rust 引擎）

`pine-host` 目前支援 M2 第 1～7 階段（DESIGN.md §3）：輸出與通知合約（第 7 階段：`label.*` 的建立、setter／getter、刪除、複製、收集、`var` 標籤與方法呼叫；`plotshape`／`plotchar`／`plotarrow`、`bgcolor`、`hline`、`fill`、`alertcondition`；`runtime.error`；完整的模型、篩選器檢視與 `context` 的 plots；沒有 `indicator()` 的腳本不輸出模型；不支援的見 DESIGN.md §3 第 7 階段）、帶狀態的內建函式（`ta.*` 約 55 個、`fixnan`、`math.sum`，每條呼叫路徑與呼叫位置各自的狀態；不支援的見 DESIGN.md §3 第 6 階段）、字串（`str.*`，含 `format.mintick`、`str.format_time`）、顏色（`color.*`）、陣列（`array.*`、方法呼叫、`for … in`、物件陣列）、對照表（`map.*`）、矩陣（`matrix.*` 的常用函式）、自訂型別（`type`、`T.new`、欄位、`copy()`）、使用者方法、列舉；使用者函式（宣告、預設參數、具名引數、每條呼叫路徑各自的 frame、參數歷史、函式進入時擷取的 `bar_index`／全域變數歷史、回傳值與元組）之外，還有宣告（含 `var`／`varip`、區塊內的宣告）、`:=` 與複合指定、運算式、內建價格序列、`barstate.*`、`na`／`nz`／`int`／`float`／`bool`、不帶狀態的 `math.*`、`plot(series, title, color, linewidth)`；歷史參照 `x[n]`（變數、內建序列、運算式紀錄、常數與動態位移、超出範圍的 RE10007／RE10008）；`if`／`switch`（敘述與值）、`for … to … by`、`while`、`break`／`continue`、迴圈的值、`var x = <迴圈>`、`once`、元組宣告。其他功能一律回 `{kind:'error', message:'not supported yet: <功能> at 行:欄'}`，對照工具把它算成「略過」而不是「不同」。

`pine-host` 另外的選項與訊息（只給對照工具用，伺服器不會送）：

| 選項／訊息 | 作用 |
| --- | --- |
| `--raw-plots` | 每個 `model` 之前多送 `{kind:'__raw', plots:[{key, title, data:[[time, value, color], …]}]}`，即模型轉換前的 `context.plots` |
| `--timing` | `done` 之前多送 `{kind:'__timing', compile, run, model, wait, read, secondary, inner, deepest, chart}`（微秒；`run` 是整次執行，其中 `wait` 等資料、`read` 讀取並轉成欄位、`secondary` 各請求的切片、`chart` 其餘的圖表執行；`secondary` 是圖表的請求在請求的 K 棒上執行的時間，不含讀取；`inner`、`deepest` 是其中請求裡的請求、更深的請求） |
| `--keep-calls` | 請求的切片保留「不可能出錯」的輔助函式呼叫（同 JavaScript 引擎），用來驗證拿掉它們不改變任何結果 |
| `--memory-limit <MB>` | 行程最多配置多少記憶體（預設 2048）；超過時回 `{kind:'error', message:'not supported yet: a script that needs this much memory'}` 後以代碼 3 結束，主機要另開一個 |
| `--ir <腳本>` | 印出編譯後的 IR 與提前計算的呼叫 |
| `{kind:'__ir', id, source}` | 以 `reply` 回 `{hoisted, dump}` |
| `{kind:'screener', id}`、`{kind:'context', id, select:['plots']}` | 第 7 階段起，靜態執行完成後回答通知主機的這兩個問題（同 JavaScript Worker）；`context` 只支援 `select: ['plots']` |

JavaScript 這一側由 `engine-oracle.cjs` 的前置程式碼攔下 `new Function` 產生的程式，記住最後一次 K 棒迴圈的 `$`（圖表 Context），在 `model` 之前送出同樣格式的 `__raw`；`__labels__` 等繪圖物件的容器不比對（模型裡會比）。

第 7 階段起，`diff-run.mjs` 的比對（`fuzz-phase23.mjs`、`corpus-phase1.mjs`、`stocks-phase6.mjs`、`stocks-phase7.mjs` 共用）另外：

- 兩個引擎跑完都再問通知主機（`web/src/pine-screen-host.ts`）會問的 `screener`（已登記的序列與 `alertcondition`）與 `context`（`select: ['plots']`），由 `engine-oracle.cjs` 的 `screen` 選項送出；Rust `pine-host` 也回答這兩個訊息。
- 用主機自己的 `lastBarLabels`（`web/src/pine-last-labels.ts`，以 `node:module` 的 `stripTypeScriptTypes` 載入）照 `pine-screen-host.ts` 的算法算出兩邊的 `ScreenResult`（標籤的文字、提示、順序、重複，plots、alerts、format）逐欄比對。
- `label.new` 標籤的 id 來自 Worker 的標籤計數器，JavaScript Worker 在多次執行之間不歸零（伺服器每檔股票開新的 Worker，所以從 0 起算）：比對前把 JavaScript 這一側的 id 平移到 Rust 的 id，一次執行只允許一個固定的位移，不一致就照原樣比、算不同。
- 沒有 `indicator()` 的腳本兩邊都沒有 `model`（主機回 `'腳本沒有輸出'`），算相同。

```sh
# 先建置
cargo build --release --manifest-path pine-rs/Cargo.toml

# 單一腳本對照（K 棒：synthetic:<根數>[:<種子>]、edge:<根數>[:<種子>]、capture:<擷取檔.json.gz>）
node pine-rs/tools/diff-run.mjs --bars edge:400 my.pine

# 產生的腳本 × 三組 K 棒（邊界值、隨機漫步、math 探測的 7,859 根日 K），前 200 個也讓 JavaScript 跑兩次確認結果不變
node pine-rs/tools/fuzz-phase1.mjs --count 3000 --seed 3 --js-twice 200 --out <暫存目錄>

# 第 2、3 階段：產生的腳本 × 三組 K 棒（--start 可接續跑同一個種子的後段）
node pine-rs/tools/fuzz-phase23.mjs --count 3000 --seed 3 --out <暫存目錄>

# 用同一套對照重跑第 1 階段的產生器（回歸測試）
node pine-rs/tools/fuzz-phase23.mjs --generator gen-phase1.mjs --count 300 --seed 11 --out <暫存目錄>

# 第 7 階段：輸出與通知合約（模型與 ScreenResult 一併比對），以及真實股票
node pine-rs/tools/fuzz-phase23.mjs --generator gen-phase7.mjs --count 100 --start 0 --seed 7 --trace --out <暫存目錄>
node pine-rs/tools/stocks-phase7.mjs --out <暫存目錄>

# 第 8 階段：前端一致（含 Pine Logs）、語料的型別破壞、日期字串、固定案例
node pine-rs/tools/fuzz-phase23.mjs --generator gen-phase8.mjs --count 100 --start 0 --seed 8 --trace --out <暫存目錄>
node pine-rs/tools/type-fuzz.mjs --count 5000 --seed 1 --out <暫存目錄>
cargo build --release --manifest-path pine-rs/Cargo.toml -p pine-std --example timestamp
node pine-rs/tools/timestamp-vectors.mjs 1000000 1
node pine-rs/tools/pin-cases.mjs pine-rs/pine-host/tests/phase8-cases.txt

# testdata 語料（各階段共用：由 Rust 前端判斷是否支援）
node pine-rs/tools/corpus-phase1.mjs --out <暫存目錄>

# L3 呼叫順序
node pine-rs/tools/schedule-phase1.mjs --count 2000

# 計時
node pine-rs/tools/bench-phase1.mjs --rounds 7

# 數字轉字串
cargo build --release --manifest-path pine-rs/Cargo.toml -p pine-num --example js_tostring
node pine-rs/tools/tostring-vectors.mjs 500000
```

## M2 第 2、3 階段的驗證結果（2026-12-21）

| 項目 | 結果 |
| --- | --- |
| L1＋L2 大量對照（`fuzz-phase23.mjs --seed 22 --trace`，第 0～999 支腳本 × 三組 K 棒；第 1000～2999 支只在較早的版本跑過一部分） | edge／synthetic／math 擷取（7,859 根）：相同 859／864／859、相同錯誤 70／67／70、不支援 47／47／47、**不同 0**、無法比較 24／22／24；L2 逐根全域變數 859／864／859 支，**0 不同** |
| JavaScript 自身重跑兩次（前 100 支） | 100 支，0 不同 |
| 第 1 階段回歸（`--generator gen-phase1.mjs --count 300 --seed 11`，三組 K 棒） | 三組 K 棒各 267 相同＋22 相同錯誤、11 不支援、**0 不同** |
| L3 呼叫順序（`schedule-phase1.mjs --count 300`） | 比較 272，272 相同，0 不同（跳過 28） |
| testdata 語料（`corpus-phase1.mjs`） | v6 1,237 支中 28 支可編譯，**28 支完全相同** |
| `cargo test --workspace`、`clippy -D warnings`、`fmt --check`、`build --release` | 全部通過 |

L2 是全域變數（`$.let/var.glb1_*`）每根 K 棒結束時的存在與數值（`engine-oracle.cjs` 的 `trace`、`pine-host --trace`），第 4 階段起另含每條呼叫路徑 frame 裡的變數：名稱寫成 `@k.名稱`，`k` 是「含有可比對變數的 frame」依建立順序的編號（兩個引擎不必用同樣的方式為路徑編號），名稱是 `$argument_*`（參數與進入時擷取的外部歷史）或函式最外層宣告的變數；區塊內的變數不逐一比對名稱（PineTS 的區塊編號不重現），它們的值經由全域變數比對到。「無法比較」是 JavaScript 迴圈超過 500 毫秒（DESIGN.md §5.1）。Rust 前端拒絕（「不支援」）的語法見 DESIGN.md §3 第 3 階段。

## M2 第 4 階段的驗證結果（2026-12-21）

| 項目 | 結果 |
| --- | --- |
| L1＋L2 大量對照（`fuzz-phase23.mjs --generator gen-phase4.mjs --count 1000 --seed 4 --trace`，三組 K 棒） | edge／synthetic／math 擷取（7,859 根）：相同 718／731／723、相同錯誤 98／93／97、不支援 135／136／136、**不同 0**、無法比較 49／40／44；L2（全域變數＋各呼叫路徑 frame 的變數）718／731／723 支，**0 不同** |
| 第 1 階段回歸（`--generator gen-phase1.mjs --count 300 --seed 11`） | 三組 K 棒各 267 相同＋22 相同錯誤、11 不支援、**0 不同**（與第 3 階段結束時相同） |
| 第 2、3 階段回歸（`fuzz-phase23.mjs --count 300 --seed 22 --trace`） | 相同 265／266／266、相同錯誤 19／18／18、不支援 13、**不同 0**、無法比較 3；L2 **0 不同** |
| testdata 語料（`corpus-phase1.mjs`） | v6 1,237 支中 28 支可編譯，**28 支完全相同**。宣告了函式的 v6 腳本有 549 支，全部先被其他尚未支援的功能擋下（`indicator(calc_bars_count=)` 229、`max_polylines_count` 50、`dynamic_requests` 38、`strategy()` 24、`request.security()` 23 等），與函式有關的拒絕只有 3 支（函式回傳顏色 2、元組函式用在元組宣告以外 1），所以可編譯數沒有增加 |
| 速度（同一次對照，只算執行） | 7,859 根：JavaScript 每支平均 769 毫秒（含編譯與模型），Rust 執行 128 毫秒；400 根：108 毫秒對 5.6 毫秒。Rust 的總時間（`rustMs`）含主機協定與逐根 L2 追蹤的 JSON，比執行時間大得多 |

第 4 階段的對照另外找到並修正了第 2、3 階段的四個問題（DESIGN.md §4 T60、T72、T79、T83）：`seed 22` 的第 1173、1536 號腳本（`fuzz-phase23.mjs --count 2000 --seed 22 --start 1000` 找到）重跑後三組 K 棒都相同；同一段（第 1000～2999 支，分 20 批各 100 支、`--trace`）全部重跑：相同 1731／1746／1735、相同錯誤 132／126／135、不支援 91、**不同 0**、無法比較 46／37／39，L2 **0 不同**。


## M2 第 5 階段的驗證結果（2026-12-22）

| 項目 | 結果 |
| --- | --- |
| L1＋L2 大量對照（`fuzz-phase23.mjs --generator gen-phase5.mjs --seed 5 --trace`，第 0～999 支，分 10 批各 100 支、最多 3 批同時跑，三組 K 棒） | edge／synthetic（各 400 根）／math 擷取（7,859 根）：相同 611／622／617、相同錯誤 168／165／170、不支援 194／188／188、**不同 0**、無法比較 27／25／25；L2（全域變數＋各呼叫路徑 frame 的變數）611／622／617 支，**0 不同** |
| 第 1 階段回歸（`--generator gen-phase1.mjs --count 300 --seed 11`） | 三組 K 棒各 267 相同＋22 相同錯誤、11 不支援、**0 不同**（與第 4 階段結束時相同） |
| 第 2、3 階段回歸（`--count 300 --seed 22 --trace`） | 相同 265／266／266、相同錯誤 19／18／18、不支援 13、**不同 0**、無法比較 3；L2 **0 不同** |
| 第 4 階段回歸（`--generator gen-phase4.mjs --count 300 --seed 4 --trace`） | 相同 232／236／233、相同錯誤 33／30／32、不支援 22、**不同 0**、無法比較 13／12／13；L2 **0 不同** |
| testdata 語料（`corpus-phase1.mjs`） | v6 1,237 支中 35 支可編譯（第 4 階段 28 支），**35 支完全相同**；新增的是對照表、矩陣、`format.mintick`、na 陣列與 na 矩陣的腳本，其餘仍先被第 5 階段以外的功能擋下（`indicator(calc_bars_count=)` 480、`strategy()` 108、`request.security()` 68、`max_polylines_count` 68 等） |
| `cargo test --workspace`（145 個測試）、`clippy -D warnings`、`fmt --check`、`build --release` | 全部通過 |
| 速度（同一次對照，只算執行） | 7,859 根：JavaScript 每支平均 819 毫秒（含編譯與模型），Rust 執行 261 毫秒；400 根：約 100 毫秒對 12.7 毫秒。第 5 階段的腳本以字串、陣列與物件為主，Rust 的時間比第 4 階段（128 毫秒）長 |

產生器的集合一律有上限（`size() < 40` 才加入），因為 7,859 根的 K 棒上每根都印出整個陣列會讓輸出呈平方成長；物件的 JSON 只在最後的 plot 印出（物件欄位存放自己的 JSON 時兩個引擎都會呈指數成長）。這次對照找到並修正的問題見 DESIGN.md §4：T60（迴圈值裡集合方法的引數讀取歷史時，IIFE 的區域變數是 `undefined`）、T83（IIFE 與函式內 switch 的例外）、T84（函式回傳的 `T.new` 引數、全域擷取）、T66、T72、T90（`color.param` 的求值順序）、T96（物件印出的欄位）、T103、T111（V8 字串長度上限）。

## M2 第 6 階段的驗證結果（2026-12-22）

| 項目 | 結果 |
| --- | --- |
| L1＋L2 大量對照（`fuzz-phase23.mjs --generator gen-phase6.mjs --seed 6 --trace`，第 0～999 支，分 10 批各 100 支、最多 3 批同時跑，三組 K 棒） | edge／synthetic（各 400 根）／math 擷取（7,859 根）：相同 550／561／553、相同錯誤 175／171／178、不支援 258／254／254、**不同 0**、無法比較 17／14／15；L2（全域變數＋各呼叫路徑 frame 的變數）550／561／553 支，**0 不同**（含 `ta.rci` 的腳本 34 支） |
| 第 1 階段回歸（`--generator gen-phase1.mjs --count 300 --seed 11 --trace`） | 三組 K 棒各 267 相同＋22 相同錯誤、11 不支援、**0 不同**（與第 5 階段結束時相同） |
| 第 2、3 階段回歸（`--count 300 --seed 22 --trace`） | 相同 265／266／266、相同錯誤 19／18／18、不支援 13、**不同 0**、無法比較 3；L2 **0 不同**（與先前相同） |
| 第 4 階段回歸（`--generator gen-phase4.mjs --count 300 --seed 4 --trace`） | 相同 232／236／233、相同錯誤 33／30／32、不支援 22、**不同 0**、無法比較 13／12／13；L2 **0 不同**（與先前相同） |
| 第 5 階段回歸（`--generator gen-phase5.mjs --count 300 --seed 5 --trace`，第 0～299 支） | 相同 182／187／185、相同錯誤 56／54／56、不支援 54／52／52、**不同 0**、無法比較 8／7／7；L2 **0 不同** |
| 第 5 階段抽查（修正 T112、T117 之後，`--generator gen-phase5.mjs --count 100 --seed 55／301／302 --trace`） | `seed 55`：相同 67／70／70、相同錯誤 14、不支援 17／14／14、無法比較 2；`seed 301`：相同 72／74／74、相同錯誤 11、不支援 17／15／15；`seed 302`：相同 64／65／64、相同錯誤 20／20／21、不支援 14／13／13、無法比較 2；三個種子都 **不同 0**、L2 **0 不同**（修正前 `seed 55` 第 18 號、`seed 302` 第 69 號不同） |
| 真實股票（`stocks-phase6.mjs`：五支 `ta.*` 腳本 × 16 份擷取 K 棒：2330、2317、2412、2454、6488、0050 日 K，週、月 K，1／5／10／15／30／60 分 K，388～10,000 根） | 80 次執行 **80 相同**，0 不同 |
| testdata 語料（`corpus-phase1.mjs`） | v6 1,237 支中 73 支可編譯（第 5 階段 35 支），**73 支完全相同**；新增的 38 支都用到 `ta.*`／`fixnan`／`math.sum`（cross-ranges、direction（`dmi`／`supertrend`／`sar`）、hour-data、missing-series、quartiles（百分位數、`percentrank`）、series-windows、trix、true-range、volume-pressure） |
| `cargo test --workspace`（160 個測試）、`clippy -D warnings`、`fmt --check`、`build --release` | 全部通過 |
| 速度 | 大量對照（只算執行，含逐根 L2 追蹤）：7,859 根 JavaScript 每支平均 944 毫秒（含編譯與模型），Rust 273 毫秒；400 根約 107 毫秒對 12.7 毫秒。`bench-phase1.mjs --script <寫了 49 個 `ta.*` 呼叫的腳本> --rounds 7`（7,859 根，不追蹤）：JavaScript 從 `execute` 到 `done` 中位數 620 毫秒；Rust 執行 140 毫秒（編譯 0.9、模型 34），但含協定的整段時間 629 毫秒——7,859 根的 K 棒與原始 plots 經 JSON 一行傳遞與解碼佔了大部分 |

第 6 階段的對照另外找到並修正了前幾階段的問題（DESIGN.md §4.10）：T112（`str.repeat` 負數次數的編譯檢查走訪整份腳本，第 5 階段 `seed 55` 第 18 號）、T117（`array.mode` 的 `-0`，第 5 階段 `seed 302` 第 69 號）、T116（`c := color.new(c, t)` 仍會折疊）、T118（常數檢查走訪 `for … in`）、T119、T126（函式最上層 switch 敘述的分支值走兩次轉換）、T127（`math.atan(false)`）、T128（元組呼叫的重新結合、回傳 `T.new` 裡的 `time[k]`、回傳 `ta` 內建變數）。開發期間另用 `seed 61`、`62`、`63` 各 300 支、`seed 6`（較早的產生器）1,000 支兩輪找問題，找到的差異都已修正並寫成單元測試（`pine-sema/tests/phase6.rs`）。

產生器會產生自己的文字不斷倍增的字串矩陣（`mx.fill(str.tostring(mx), …)`），7,859 根時 Rust 主機的一行輸出會超過 Node 字串上限；`node-engine.cjs` 改為自行切行，超過 400 MB 的一行讓這次執行算「無法比較」並重開引擎（`fuzz-phase23.mjs`），不再讓整批對照當掉。

## M2 第 7 階段的驗證結果（2026-12-22）

全部數字都用同一個最終執行檔 `pine-host.exe`（sha256 前 16 碼 `fb5b37dfc2708624`，與目前原始碼 `cargo build --release` 的結果相同）跑出；比對範圍是原始 plots、整個模型（標籤的每個欄位與順序；`label.new` 的 id 允許一次執行一個固定位移）、通知主機算出的 `ScreenResult`（主機自己的 `lastBarLabels`）與錯誤文字，第 1～6 階段的回歸也都在這套比對下重跑。

| 項目 | 結果 |
| --- | --- |
| L1＋L2 大量對照（`fuzz-phase23.mjs --generator gen-phase7.mjs --seed 7 --trace`，第 0～999 支，分 10 批各 100 支、最多 3 批同時跑，三組 K 棒） | edge／synthetic（各 400 根）／math 擷取（7,859 根）：相同 807／811／811、相同錯誤 129／129／129、不支援 57／53／53、**不同 0**、無法比較 7／7／7；L2（全域變數＋各呼叫路徑 frame 的變數）807／811／811 支，**0 不同**；`prepare` 948 相同、52 不支援、0 不同。不支援的原因全部來自前段的第 6 階段腳本（如 `ta` 引數的計算位移、從 switch／if 回傳 `time`），沒有一項是第 7 階段的功能 |
| 第 1 階段回歸（`--generator gen-phase1.mjs --count 300 --seed 11 --trace`） | 三組 K 棒各 267 相同＋22 相同錯誤、11 不支援、**0 不同**（與先前相同） |
| 第 2、3 階段回歸（`--count 300 --seed 22 --trace`） | 相同 265／266／266、相同錯誤 19／18／18、不支援 13、**不同 0**、無法比較 3；L2 **0 不同**（與先前相同） |
| 第 4 階段回歸（`--generator gen-phase4.mjs --count 300 --seed 4 --trace`） | 相同 232／236／233、相同錯誤 33／30／32、不支援 22、**不同 0**、無法比較 13／12／13；L2 **0 不同**（與先前相同） |
| 第 5 階段回歸（`--generator gen-phase5.mjs --count 300 --seed 5 --trace`） | 相同 182／187／185、相同錯誤 56／54／56、不支援 54／52／52、**不同 0**、無法比較 8／7／7；L2 **0 不同**（與先前相同） |
| 第 6 階段回歸（`--generator gen-phase6.mjs --count 300 --seed 6 --trace`） | 相同 159／164／160、相同錯誤 57／55／58、不支援 78／77／77、**不同 0**、無法比較 6／4／5；L2 **0 不同**。同樣 300 支在第 6 階段結束時是相同 142／147／144、不支援 96／95／95：§4 T113 的提前計算（函式或區塊裡把 `ta.obv` 這類內建變數當引數）讓每組多 18 支（6%）可以執行 |
| 真實股票（`stocks-phase7.mjs`：五支輸出腳本 × 16 份擷取 K 棒，388～10,000 根） | 80 次執行 **80 相同**，0 不同；模型裡共 158,699 個標籤，`ScreenResult` 共 143 個最後一根的標籤 |
| 真實股票（`stocks-phase6.mjs`，回歸） | 80 次執行 **80 相同** |
| testdata 語料（`corpus-phase1.mjs`） | v6 1,237 支中 79 支可編譯（第 6 階段 73 支），**79 支完全相同**；新增的 6 支：`pine-tv-taiwan-signal-markers-20261127-v6`、`…-absolute-v6`、`pine-tv-taiwan-stock-sizes-20261127-compact-v6`、`pine-tv-taiwan-plot-budget-20261126-v6-repeated-marker-color`、`…-v6-strategy-alertcondition`、`pine-tv-taiwan-v6-runtime-error-20261204` |
| `cargo test --workspace`（172 個測試）、`clippy -D warnings`、`fmt --check`、`build --release` | 全部通過 |
| 速度 | 大量對照（7,859 根，含逐根 L2 追蹤）：JavaScript 每支平均 781.5 毫秒（從 `execute` 到 `done` 再加上主機的 `screener`、`context` 兩問），Rust 執行 181.9 毫秒；400 根：87.5／77.7 毫秒對 8.6／8.8 毫秒。畫很多標籤的腳本（每根 5～7 個 `label.new`、setter、`label.delete(lb[1])`、`plotshape`／`plotchar`／`plotarrow`，`max_labels_count = 500`，7,859 根）：電腦空閒時 Rust 執行 173 毫秒（其中約 90 毫秒是 `str.tostring(x, "#.##")` 的格式化）；在其他工作佔用一半處理器時量到 JavaScript 中位數 730 毫秒、Rust 執行 190 毫秒＋模型 41 毫秒＋編譯 0.5 毫秒，含協定的整段 535 毫秒——大模型經 JSON 一行傳遞與解碼佔了其餘（DESIGN.md §5 第 13 點） |

開發期間另用 `seed 71～75`（各 40～100 支）找問題，沒有找到與探測結果不同的地方；`label` 的收集改成記住存活數（原本每建一個標籤數一次，畫很多標籤時 Rust 執行 220 毫秒），之後全部對照用新的執行檔重跑。

## M2 第 8 階段的驗證結果（2026-12-22）

全部數字都用同一個最終執行檔 `pine-host.exe`（sha256 前 16 碼 `479bed72c4f7dda1`，與目前原始碼 `cargo build --release` 的結果相同）跑出。比對範圍除了第 7 階段的原始 plots、模型、`ScreenResult`、`prepare` 與錯誤文字，本階段再加上 Pine Logs（`log.*` 與執行期警告的層級、文字、順序）。「相同錯誤」表示兩個引擎給出文字與位置都相同的錯誤。

| 項目 | 結果 |
| --- | --- |
| L1＋L2 大量對照（`fuzz-phase23.mjs --generator gen-phase8.mjs --seed 8 --trace`，第 0～999 支，分 10 批各 100 支，三組 K 棒） | edge／synthetic（各 400 根）／math 擷取（7,859 根）：相同 603／616／616、相同錯誤 260／260／260、不支援 122／123／123、**不同 0**、無法比較 15／1／1；L2 603／616／616 支，**0 不同**；`prepare` 884 相同、116 不支援、0 不同 |
| 兩個沒用過的新種子（`--seed 20261222`、`--seed 9177`，各 100 支） | 相同 59／61／61 與 57／58／58、相同錯誤 28 與 24、不支援 11／11／11 與 17／18／18、**不同 0**、無法比較 2／0／0 與 2／0／0；L2 **0 不同** |
| 第 1 階段回歸（`--generator gen-phase1.mjs --count 300 --seed 11 --trace`） | 三組 K 棒各 277 相同＋23 相同錯誤、**0 不支援**（先前 11）、**0 不同** |
| 第 2、3 階段回歸（`--count 300 --seed 22 --trace`） | 相同 265／266／266、相同錯誤 19／18／18、不支援 13、**不同 0**、無法比較 3；L2 **0 不同**（與先前相同） |
| 第 4 階段回歸（`--generator gen-phase4.mjs --count 300 --seed 4 --trace`） | 相同 235／239／236、相同錯誤 33／30／32、不支援 19（先前 22）、**不同 0**、無法比較 13／12／13；L2 **0 不同** |
| 第 5 階段回歸（`--generator gen-phase5.mjs --count 300 --seed 5 --trace`） | 相同 196／202／200、相同錯誤 65／62／64、不支援 31／29／29（先前 54／52／52）、**不同 0**、無法比較 8／7／7；L2 **0 不同** |
| 第 6 階段回歸（`--generator gen-phase6.mjs --count 300 --seed 6 --trace`） | 相同 174／180／176、相同錯誤 68／66／69、不支援 52／50／50（先前 78／77／77）、**不同 0**、無法比較 6／4／5；L2 **0 不同** |
| 第 7 階段回歸（`--generator gen-phase7.mjs --count 300 --seed 7 --trace`） | 相同 244、相同錯誤 43、不支援 12、**不同 0**、無法比較 1；L2 **0 不同** |
| 先前已知有差異的兩個種子（`gen-phase5.mjs --seed 511`、`gen-phase6.mjs --seed 611`，各 100 支） | 相同 64／65／65 與 54／57／57、相同錯誤 19 與 29／27／27、不支援 13／12／12 與 15／14／14、**不同 0**、無法比較 4 與 2；L2 **0 不同** |
| 型別破壞（`type-fuzz.mjs --count 6000 --seed 21`，從語料中 500 支腳本產生） | 相同 1,145、相同錯誤 2,780（214 種錯誤）、不支援 2,075、**不同 0**、無法比較 0 |
| 日期字串（`timestamp-vectors.mjs 1000000 8`） | 100 萬個字串 **0 不同**（989,498 個相同；10,502 個依執行機器的當地時區解讀，移植拒絕、不比對） |
| 真實股票（`stocks-phase6.mjs`、`stocks-phase7.mjs`） | 各 80 次執行 **80 相同**；模型共 158,699 個標籤、`ScreenResult` 143 個最後一根的標籤（與第 7 階段相同） |
| testdata 語料（`corpus-phase1.mjs`） | v6 1,237 支中 **500 支可編譯**（第 7 階段 79 支），共 1,009 次執行，**500 支完全相同**（292 支給出模型、200 支是相同的錯誤、8 支兩者都有）。其餘 737 支的原因幾乎都是後面階段的功能：`request.*` 379（`request.security()` 198、`request.financial()` 79、`request.security_lower_tf()` 67、`request.earnings()` 18 等）、線條／方框／表格／折線等繪圖 121、`strategy.*` 106、`ticker.*` 56、函式庫 33；其他 42（`time()` 7、`timenow` 5、正的 plot 位移 5、`matrix.eigenvalues` 4 等） |
| `cargo test --workspace`（186 個測試，另有 555 個固定案例由其中一個測試重播）、`clippy -D warnings`、`fmt --check`、`build --release` | 全部通過（1 個既有測試需要另外產生的向量檔，平常略過） |
| 速度 | 大量對照（7,859 根，含逐根 L2 追蹤，三個程序同時跑，含以錯誤結束的腳本）：JavaScript 每支平均 764 毫秒，Rust 執行 105 毫秒；400 根：83／67 毫秒對 4.6／4.7 毫秒。電腦空閒時用一支 38 行的一般指標（`input.*`、覆載、陣列方法、切換回傳字串、日曆、標籤；`bench-phase1.mjs --rounds 7`，7,859 根，不追蹤）：JavaScript 中位數 441 毫秒；Rust 編譯 1.2＋執行 53＋模型 24 毫秒，含協定整段 267 毫秒 |

大量對照的「不支援」主要來自產生器刻意放進的錯誤敘述（約三分之一的腳本放一行 TradingView 會拒絕的寫法）：現行引擎有一部分照樣執行（例如把字串當長度），移植刻意拒絕而不模仿。

開發期間另用 `seed 511`、`611`、`801～804`、`811`、`812`、`820`、`830`、`840`、`841`、`850`、`851`、`860`、`870～872`、`880～882`、`91`、`92`（第 4～8 階段的產生器）與 `type-fuzz.mjs` 種子 5～10、21～26、91、92（約五萬七千支）找問題，找到的差異都已修正、寫成固定案例並記在 DESIGN.md §4（T142～T170）。其中屬於先前階段的問題：T166（方法在集合與標籤上的呼叫）、T167（`label.delete(label.new(…)[1])` 刪掉的是剛建立的標籤）、T169（迴圈值與切換值裡 `else if` 條件的呼叫提前執行）、T147（函式內 `session.is*[1]` 的擷取）、T103（覆載函式的錯誤框架名稱、方法的 `this`）、T168（極大的長度讓 `ta.linreg`／`ta.alma` 配置數十 GB 記憶體，現在拒絕）。

## M3 的 A 期（頂層 `request.security`）的驗證結果（2026-12-23）

全部數字都用同一個最終執行檔 `pine-host.exe`（sha256 前 16 碼 `93c16dac9a5e56e1`，與目前原始碼 `cargo build --release` 的結果相同）跑出。參考是 7dd613ec 的伺服器版（`--runtime server`）。比對範圍是原始 plots（逐位元）、整個模型、Pine Logs、`ScreenResult`、錯誤文字與讀取的集合（`bars` 的代號、週期、範圍；Rust 每個資料集只讀一次）。M3 的每支腳本 Rust 都跑兩次：預設，以及 `--keep-calls`（切片保留不可能出錯的輔助函式呼叫）；「開關不同」表示這兩次有任何差異。M2 各階段三組 K 棒的數字不同時以「／」分開。

| 項目 | 結果 |
| --- | --- |
| 大量對照（`fuzz-m3.mjs --seed 11`，2,100 支，圖 `1D:30`） | 相同 1,148、相同錯誤 704、不支援 233、**不同 0**、無法比較 15；開關不同 0 |
| 大量對照（`fuzz-m3.mjs --seed 11`，2,100 支，圖 `60:50`） | 相同 1,111、相同錯誤 741、不支援 233、**不同 0**、無法比較 15；開關不同 0 |
| 新種子 `--seed 424242`（100 支，日、60 分、15 分、週線四種圖） | 四種圖都是 **0 不同**、開關不同 0（不支援 15 支） |
| 新種子 `--seed 271828`（100 支，日、60 分、15 分、週線四種圖） | 四種圖都是 **0 不同**、開關不同 0（不支援 11 支） |
| L3（`slices-m3.mjs --count 1000 --seed 31`、`32`：每個請求的切片逐句比對，以及運算元是否每個週期都執行，R40） | 3,616 個切片，**3,616 相同、0 不同**；其中 374 個每個週期都執行；另 689 個只是 K 棒欄位，沒有切片 |
| 固定案例（`pine-host/tests/m3a-cases.txt`，52 支，含 DESIGN-M3.md §M1.5、§M1.6 每一列與 R28～R40） | 與 JavaScript 引擎完全相同（`cargo test` 重播，讀取也相同且各只一次；`--keep-calls` 亦同） |
| testdata 裡呼叫 `request.security()` 的 v6 腳本（`corpus-m3.mjs`） | 265 支中支援 **16 支，全部相同**（14 支有結果、2 支是相同的錯誤）；其餘 249 支不支援：字串運算元 54、請求裡的請求 34、`security_lower_tf` 22、`calc_bars_count`（呼叫或宣告） 37、`gaps_on` 17、`ticker.*` 23、函式庫 8、函式或區塊裡的請求 11、超過 40 個請求 6，其他 37 |
| M2 第 1 階段回歸（`--generator gen-phase1.mjs --count 300 --seed 41 --trace`） | 相同 276、相同錯誤 22、不支援 2、**不同 0**、無法比較 0；L2 **0 不同**；`prepare` 0 不同 |
| M2 第 2、3 階段回歸（`--generator gen-phase23.mjs --count 300 --seed 41 --trace`） | 相同 264／267／265、相同錯誤 14／13／13、不支援 16、**不同 0**、無法比較 6／4／6；L2 **0 不同**；`prepare` 0 不同 |
| M2 第 4 階段回歸（`--generator gen-phase4.mjs --count 300 --seed 41 --trace`） | 相同 229／233／232、相同錯誤 20／20／22、不支援 33／34／34、**不同 0**、無法比較 18／13／12；L2 **0 不同**；`prepare` 0 不同 |
| M2 第 5 階段回歸（`--generator gen-phase5.mjs --count 300 --seed 41 --trace`） | 相同 214／220／218、相同錯誤 48、不支援 31／27／27、**不同 0**、無法比較 7／5／7；L2 **0 不同**；`prepare` 0 不同 |
| M2 第 6 階段回歸（`--generator gen-phase6.mjs --count 300 --seed 41 --trace`） | 相同 168／173／168、相同錯誤 72／70／73、不支援 54／52／53、**不同 0**、無法比較 6／5／6；L2 **0 不同**；`prepare` 0 不同 |
| M2 第 7 階段回歸（`--generator gen-phase7.mjs --count 300 --seed 41 --trace`） | 相同 249／250／249、相同錯誤 33、不支援 14／13／13、**不同 0**、無法比較 4／4／5；L2 **0 不同**；`prepare` 0 不同 |
| M2 第 8 階段回歸（`--generator gen-phase8.mjs --count 300 --seed 41 --trace`） | 相同 174／177／177、相同錯誤 83、不支援 39／40／40、**不同 0**、無法比較 4／0／0；L2 **0 不同**；`prepare` 0 不同 |
| testdata 整個語料（`corpus-phase1.mjs --runtime server`） | 1,237 支 v6 腳本中支援 **515 支，515 支完全相同**、0 不同 |
| `cargo test --workspace`、`clippy -D warnings`、`fmt --check` | 205 個測試通過、0 失敗、1 略過（需要外部向量檔）；其餘通過 |

產生器裡約一成的腳本不支援：請求用到繪圖函式的結果（JavaScript 引擎的 CE10057）、語言核心還沒有的寫法、刻意放進的請求裡的請求；名稱相撞而無法確定的（R40）2,100 支裡 1 支。

L3 與手寫案例抓到大量對照沒抓到的錯：第一輪 2,100 支是 0 不同，之後 L3 與手寫案例仍找出 R36～R40，其中 R36、R39 是 M2 就有的（圖表本身算錯）。原因是產生器幾乎不寫那些句子；`gen-m3a.mjs` 與 `gen-order.mjs`（接在 `gen-phase6.mjs` 的腳本後面）已補上。之後新增功能時，數值對照與 L3 兩種都要跑。

### 速度（`bench-m3.mjs`，每項 5 次取中位數，毫秒）

圖表 204 根日 K。「輔助」是請求上方、請求用不到的輔助函式呼叫數（圖表會畫出它們的值）。時間拆分依序是等資料／讀取成欄位／切片／圖表／編譯／模型；總時間還包含輸出的寫出、行程間傳輸與工具端的解析：輔助函式的值都畫成線，每條線約 14 KB 的模型文字，26 條時多出約 20～35 毫秒（不加 `--raw-plots` 時 371 KB、總共 41 毫秒中約 18 毫秒）。計算的時間請看拆分；正式接上主機時輸出也可以改成欄位式。

| 週期（根數） | 請求點 | 輔助 | JavaScript | Rust | 倍數 | Rust 保留呼叫 | 倍數 | Rust 時間拆分 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 分（59,890） | 1 | 0 | 307 | 44 | 7.0 | 42 | 7.3 | 12／8.0／21／0.9／0.7／0.1 |
| 1 分（59,890） | 1 | 8 | 1,130 | 57 | 20.0 | 378 | 3.0 | 13／7.7／21／2.7／1.1／0.9 |
| 1 分（59,890） | 1 | 26 | 3,067 | 86 | 35.9 | 1,192 | 2.6 | 12／8.0／21／6.8／2.0／2.6 |
| 1 分（59,890） | 2 | 0 | 597 | 73 | 8.2 | 70 | 8.5 | 13／10／45／1.4／0.9／0.2 |
| 1 分（59,890） | 2 | 8 | 2,365 | 82 | 28.8 | 795 | 3.0 | 13／8.5／43／3.2／1.6／1.0 |
| 1 分（59,890） | 2 | 26 | 6,259 | 111 | 56.6 | 2,145 | 2.9 | 13／8.5／45／7.2／2.4／2.5 |
| 1 分（59,890） | 4 | 0 | 1,195 | 109 | 11.0 | 193 | 6.2 | 13／7.7／80／1.4／1.1／0.4 |
| 1 分（59,890） | 4 | 8 | 4,608 | 121 | 38.1 | 1,484 | 3.1 | 13／8.6／82／3.1／1.9／1.0 |
| 1 分（59,890） | 4 | 26 | 12,325 | 150 | 82.1 | 4,459 | 2.8 | 13／8.0／83／7.1／3.2／2.7 |
| 5 分（11,978） | 1 | 0 | 72 | 11 | 6.8 | 11 | 6.5 | 2.2／1.6／4.2／0.2／0.8／0.1 |
| 5 分（11,978） | 1 | 8 | 253 | 23 | 10.8 | 88 | 2.9 | 2.4／1.5／4.1／2.0／1.3／0.7 |
| 5 分（11,978） | 1 | 26 | 642 | 51 | 12.6 | 250 | 2.6 | 2.2／1.7／4.3／5.7／2.0／2.3 |
| 5 分（11,978） | 2 | 0 | 121 | 16 | 7.6 | 17 | 7.0 | 2.1／1.4／8.0／0.3／0.8／0.2 |
| 5 分（11,978） | 2 | 8 | 480 | 33 | 14.7 | 164 | 2.9 | 2.2／1.3／8.9／2.2／1.5／0.8 |
| 5 分（11,978） | 2 | 26 | 1,407 | 57 | 24.7 | 471 | 3.0 | 2.2／1.4／8.5／5.7／2.5／2.3 |
| 5 分（11,978） | 4 | 0 | 240 | 26 | 9.2 | 43 | 5.6 | 2.0／1.4／16／0.4／1.0／0.3 |
| 5 分（11,978） | 4 | 8 | 999 | 41 | 24.5 | 310 | 3.2 | 2.1／1.4／17／2.4／2.1／1.0 |
| 5 分（11,978） | 4 | 26 | 2,490 | 66 | 37.6 | 938 | 2.7 | 2.1／1.5／16／6.3／3.2／2.7 |
| 15 分（4,068） | 1 | 0 | 30 | 5.1 | 5.9 | 5.6 | 5.4 | 0.7／0.5／1.4／0.1／0.7／0.1 |
| 15 分（4,068） | 1 | 8 | 113 | 19 | 5.8 | 41 | 2.8 | 1.1／0.5／1.6／2.0／1.4／0.9 |
| 15 分（4,068） | 1 | 26 | 267 | 43 | 6.3 | 114 | 2.3 | 0.8／0.4／1.4／5.5／2.0／2.1 |
| 15 分（4,068） | 2 | 0 | 54 | 8.0 | 6.8 | 7.7 | 7.1 | 0.8／0.4／2.8／0.2／0.8／0.2 |
| 15 分（4,068） | 2 | 8 | 187 | 20 | 9.3 | 64 | 2.9 | 0.8／0.4／2.8／1.9／1.4／0.8 |
| 15 分（4,068） | 2 | 26 | 448 | 42 | 10.6 | 180 | 2.5 | 0.8／0.4／2.3／5.2／2.0／2.1 |
| 15 分（4,068） | 4 | 0 | 91 | 15 | 6.2 | 13 | 7.2 | 0.8／0.4／6.3／0.4／1.1／0.3 |
| 15 分（4,068） | 4 | 8 | 340 | 25 | 13.6 | 110 | 3.1 | 0.7／0.4／5.2／2.1／1.8／0.9 |
| 15 分（4,068） | 4 | 26 | 959 | 53 | 18.0 | 372 | 2.6 | 0.9／0.4／7.3／5.8／3.1／2.2 |
| 60 分（1,130） | 1 | 0 | 15 | 3.1 | 4.9 | 3.1 | 4.8 | 0.2／0.1／0.4／0.1／0.6／0.1 |
| 60 分（1,130） | 1 | 8 | 54 | 15 | 3.5 | 21 | 2.5 | 0.3／0.2／0.4／2.0／1.3／0.7 |
| 60 分（1,130） | 1 | 26 | 108 | 43 | 2.5 | 65 | 1.7 | 0.3／0.2／0.4／5.7／1.9／2.3 |
| 60 分（1,130） | 2 | 0 | 22 | 4.5 | 5.0 | 4.7 | 4.7 | 0.3／0.1／0.6／0.2／0.7／0.2 |
| 60 分（1,130） | 2 | 8 | 72 | 16 | 4.6 | 30 | 2.4 | 0.3／0.1／0.8／1.7／1.3／0.7 |
| 60 分（1,130） | 2 | 26 | 172 | 40 | 4.3 | 75 | 2.3 | 0.4／0.1／0.7／4.9／2.0／2.2 |
| 60 分（1,130） | 4 | 0 | 39 | 9.4 | 4.1 | 9.5 | 4.1 | 0.3／0.1／1.9／0.3／0.9／0.3 |
| 60 分（1,130） | 4 | 8 | 151 | 20 | 7.6 | 43 | 3.5 | 0.3／0.1／1.4／1.9／1.7／0.8 |
| 60 分（1,130） | 4 | 26 | 316 | 50 | 6.3 | 124 | 2.6 | 0.3／0.1／2.0／5.9／2.9／2.5 |

量測時把工具固定在效能核心（`ProcessorAffinity = 0xFFF`，子程序沿用）。深夜沒有人操作時不固定，兩個引擎都慢約一倍（同一組 JavaScript 732 毫秒，固定後 341 毫秒），多半是 Windows 把背景程式排到節能核心；倍數大致不變，但絕對時間不能用。

### 記憶體（一分鐘 59,890 根，行程的最大工作集）

| 請求點 | 輔助 | 參數 | 剛啟動 | 跑一次後 | 同一行程跑五次後 |
| --- | --- | --- | --- | --- | --- |
| 1 | 0 | 預設 | 5 MB | 18 MB | 19 MB |
| 4 | 0 | 預設 | 7 MB | 18 MB | 19 MB |
| 4 | 26 | 預設 | 7 MB | 18 MB | 19 MB |
| 4 | 26 | `--keep-calls` | 7 MB | 67 MB | 68 MB |
| 40 | 0 | 預設 | 7 MB | 41 MB | 42 MB |

## M3 的 B 期（各種位置的 `request.security`）的驗證結果（2026-12-23）

全部數字都用同一個最終執行檔 `pine-host.exe`（sha256 前 16 碼 `b535ea05c04d829b`）跑出。它就是目前原始碼的建置結果：重新連結的執行檔只差 24 個位元組（連結時間與偵錯識別碼），所以每次重建的雜湊都不同，要逐位元組比對。參考是 65b48543 的伺服器版（`--runtime server`）。比對範圍與 A 期相同；每支腳本 Rust 都跑兩次（預設與 `--keep-calls`）。

| 項目 | 結果 |
| --- | --- |
| 大量對照（`fuzz-m3.mjs --generator gen-m3b.mjs --seed 9601`，2,000 支，圖 `1D:30`） | 相同 1,492、相同錯誤 280、不支援 228、**不同 0**、無法比較 0；開關不同 0 |
| 大量對照（同上 2,000 支，圖 `60:50`） | 相同 1,511、相同錯誤 261、不支援 228、**不同 0**、無法比較 0；開關不同 0 |
| 新種子 `--seed 9602`、`9603`（各 100 支，日、60 分、15 分、週線四種圖） | 四種圖都是 **0 不同**、開關不同 0（不支援 17、11 支） |
| 矩陣（`grid-m3.mjs` 的 3,275 支，圖 `1D:10`、`1W:6`） | 各為相同 3,157、相同錯誤 0、不支援 118、**不同 0**；開關不同 0 |
| L3（`slices-m3.mjs --generator gen-m3b.mjs --count 1500 --seed 9606`） | 3,661 個切片**全部相同**（切片、單獨執行的運算元、時間元組、整支腳本四種計畫都有） |
| L3（A 期產生器 `--count 500 --seed 11`；矩陣 3,275 支） | 926 個與 3,484 個切片**全部相同** |
| 固定案例（`m3b-cases.txt` 302 支、`m3a-cases.txt` 52 支） | 與 JavaScript 引擎完全相同（`cargo test` 重播；`--keep-calls` 亦同） |
| testdata 裡呼叫 `request.security()` 的 v6 腳本（`corpus-m3.mjs`，L3 用 `slices-m3.mjs`） | 265 支中支援 **23 支（A 期 16 支），全部相同**；切片 669 個全部相同 |
| A 期回歸（`fuzz-m3.mjs --generator gen-m3a.mjs --seed 11 --count 500`，圖 `1D:30`、`60:50`） | 相同 270／263、相同錯誤 182／189、不支援 48、**不同 0**；開關不同 0 |
| M2 第 1 階段回歸（`--count 300 --seed 41 --trace`，下同；三組 K 棒依序為 edge、synthetic、math 擷取） | 相同 276、相同錯誤 22、不支援 2、**不同 0**；L2 **0 不同**；`prepare` 0 不同 |
| M2 第 2、3 階段回歸 | 相同 264／267／265、相同錯誤 14／13／13、不支援 16、**不同 0**、無法比較 6／4／6；L2 **0 不同** |
| M2 第 4 階段回歸 | 相同 239／243／242、相同錯誤 20／20／22、不支援 23／24／24、**不同 0**、無法比較 18／13／12；L2 **0 不同** |
| M2 第 5 階段回歸 | 相同 222／229／227、相同錯誤 48／47／47、不支援 23／19／19、**不同 0**、無法比較 7／5／7；L2 **0 不同** |
| M2 第 6 階段回歸 | 相同 168／172／168、相同錯誤 71／70／72、不支援 55／53／54、**不同 0**、無法比較 6／5／6；L2 **0 不同** |
| M2 第 7 階段回歸 | 相同 248／249／248、相同錯誤 32、不支援 16／15／15、**不同 0**、無法比較 4／4／5；L2 **0 不同** |
| M2 第 8 階段回歸 | 相同 175／178／178、相同錯誤 84、不支援 37／38／38、**不同 0**、無法比較 4／0／0；L2 **0 不同** |
| testdata 整個語料（`corpus-phase1.mjs --runtime server`） | 1,237 支 v6 腳本中支援 **524 支（A 期 515 支）**，**0 不同** |
| `cargo test --workspace`、`clippy -D warnings`、`fmt --check` | 220 個測試通過、0 失敗、1 略過（需要外部向量檔）；其餘通過 |

產生器的腳本約 11% 不支援，前三名是：運算元或外圍條件用到另一個請求（63 支）、延遲求值位置的布林或文字（56 支，JavaScript 引擎自己會堆疊溢位）、在函式裡對全域變數賦值（49 支，Pine 本來就不允許）。

**隨機腳本漏掉的。** 有好幾條「看東西寫在哪裡」的規則，在數千支隨機腳本都相同的時候其實是錯的：請求後方的呼叫路徑（R47）、含 `time` 的時間元組、具名引數的合併、兩個迴圈界限共用函式變數（T173）。L3 抓到一部分，其餘是用矩陣抓到的：拿一條規則，乘上它可能遇到的每一種東西，每支腳本只差一處。寫一組要幾分鐘，跑一次要幾十秒，下一期應該先做這個。

矩陣有一次整組「相同」是假的：腳本開頭用了 Pine 不准的函式名稱 `text`，兩個引擎給出同樣的編譯錯誤。現在會一起看相同錯誤的數目。

### 速度（`bench-m3.mjs --rule`，每項 5 次取中位數，毫秒，固定在效能核心）

形狀像規則的合成腳本：八個請求點（頂層 2、函式 3、`if` 區塊 3），每個取回自訂函式的 2～6 個數字與布林，其中一個函式被呼叫兩次；「混合」是 1、5、15、60 分與日輪流。「輔助」是請求用不到的輔助函式呼叫數。時間拆分依序是等資料／讀取成欄位／編譯／次要執行／圖表／模型。

| 圖表日 K | 週期（根數） | 輔助 | JavaScript | Rust | 倍數 | Rust 保留呼叫 | 倍數 | Rust 時間拆分 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 60 | 1 分（21,730） | 0 | 10,109 | 215 | 47.1 | 450 | 22.5 | 4.2／3.2／6.3／194／1.6／0.5 |
| 60 | 1 分（21,730） | 10 | 30,886 | 229 | 134.7 | 1,784 | 17.3 | 5.1／3.2／9.8／199／2.3／0.9 |
| 60 | 1 分（21,730） | 26 | 58,923 | 231 | 254.8 | 4,078 | 14.4 | 4.1／3.0／12／193／3.5／1.2 |
| 60 | 5 分（4,346） | 0 | 2,071 | 56 | 36.7 | 99 | 21.0 | 0.9／0.7／6.8／40／1.0／0.5 |
| 60 | 5 分（4,346） | 10 | 6,458 | 63 | 103.3 | 386 | 16.7 | 0.9／0.6／9.7／39／1.7／0.8 |
| 60 | 5 分（4,346） | 26 | 12,474 | 68 | 182.1 | 924 | 13.5 | 1.0／0.6／11／38／2.6／1.3 |
| 60 | 15 分（1,476） | 0 | 734 | 25 | 29.6 | 37 | 19.9 | 0.4／0.2／5.9／12／0.8／0.4 |
| 60 | 15 分（1,476） | 10 | 2,213 | 36 | 61.6 | 144 | 15.4 | 0.5／0.2／9.3／13／1.6／0.8 |
| 60 | 15 分（1,476） | 26 | 4,270 | 40 | 106.6 | 320 | 13.4 | 0.4／0.2／11／12／2.3／1.3 |
| 60 | 60 分（410） | 0 | 295 | 16 | 18.9 | 16 | 18.0 | 0.2／0.1／6.1／3.2／0.7／0.4 |
| 60 | 60 分（410） | 10 | 760 | 23 | 32.5 | 50 | 15.2 | 0.2／0.1／9.0／3.5／1.4／0.8 |
| 60 | 60 分（410） | 26 | 1,318 | 31 | 42.1 | 104 | 12.6 | 0.3／0.1／10／3.5／2.3／1.1 |
| 60 | 混合（21,730） | 0 | 1,858 | 82 | 22.6 | 147 | 12.6 | 6.1／3.5／6.6／57／1.4／0.4 |
| 60 | 混合（21,730） | 10 | 4,975 | 82 | 60.6 | 523 | 9.5 | 5.7／3.1／8.9／54／2.0／0.7 |
| 60 | 混合（21,730） | 26 | 9,067 | 87 | 104.7 | 1,209 | 7.5 | 5.7／2.9／9.8／52／2.8／1.0 |
| 204 | 1 分（59,890） | 0 | 27,919 | 617 | 45.3 | 1,360 | 20.5 | 14／7.3／7.1／563／4.0／1.1 |
| 204 | 1 分（59,890） | 10 | 87,591 | 594 | 147.4 | 5,077 | 17.3 | 12／7.9／8.9／534／6.1／2.0 |
| 204 | 1 分（59,890） | 26 | 167,386 | 591 | 283.2 | 11,349 | 14.7 | 12／7.3／10／503／8.6／3.0 |
| 204 | 5 分（11,978） | 0 | 5,710 | 148 | 38.5 | 255 | 22.4 | 2.7／1.4／7.5／115／3.0／1.1 |
| 204 | 5 分（11,978） | 10 | 16,831 | 150 | 112.3 | 1,029 | 16.4 | 2.3／1.3／8.7／103／5.3／2.2 |
| 204 | 5 分（11,978） | 26 | 32,705 | 175 | 187.0 | 2,316 | 14.1 | 2.1／1.2／10／104／7.6／2.9 |
| 204 | 15 分（4,068） | 0 | 2,038 | 59 | 34.6 | 100 | 20.3 | 0.8／0.4／6.2／33／2.5／1.2 |
| 204 | 15 分（4,068） | 10 | 6,007 | 80 | 75.4 | 381 | 15.7 | 0.9／0.4／8.9／37／4.7／1.9 |
| 204 | 15 分（4,068） | 26 | 11,152 | 100 | 111.7 | 889 | 12.6 | 0.8／0.4／11／35／7.4／2.9 |
| 204 | 60 分（1,130） | 0 | 630 | 35 | 17.8 | 45 | 13.9 | 0.3／0.2／6.2／9.8／2.3／1.2 |
| 204 | 60 分（1,130） | 10 | 1,739 | 50 | 34.6 | 126 | 13.8 | 0.4／0.2／7.8／8.8／4.3／1.8 |
| 204 | 60 分（1,130） | 26 | 3,527 | 78 | 45.4 | 282 | 12.5 | 0.4／0.1／11／9.9／8.1／3.2 |
| 204 | 混合（59,890） | 0 | 4,545 | 195 | 23.3 | 381 | 11.9 | 16／8.3／6.0／146／3.2／1.2 |
| 204 | 混合（59,890） | 10 | 10,662 | 217 | 49.1 | 1,502 | 7.1 | 16／7.9／9.0／148／5.8／2.0 |
| 204 | 混合（59,890） | 26 | 19,916 | 229 | 86.9 | 3,316 | 6.0 | 17／7.8／9.6／144／8.2／2.9 |

**合成腳本的倍數不能直接套到真實規則。** 這裡的輔助函式都能證明不會出錯，Rust 整個略過；真實規則的運算元本身就重，也不一定能略過。主工作階段用真實資料（2330、日 K 500 根、一分鐘 61,698 根）量到的規則 8（巢狀請求攤平之後）是 21.7 秒對 102.5 秒，**4.7 倍**，比較接近上表的「保留呼叫」一欄再打折。

熱點取樣（一分鐘、10 個輔助、預設）：`Vm::eval` 27%、堆積配置與釋放約 30%（`RtlSizeHeap` 17%、`RtlFreeHeap` 12%、`RtlAllocateHeap` 2%）、`Vm::exec` 5%、`Store::get_with` 2%、`ta` 的視窗極值 2%。保留呼叫時比例幾乎相同。留給 H 期。

### 記憶體（一分鐘 59,890 根，行程的最大工作集）

| 腳本 | 剛啟動 | 跑一次後 | 同一行程跑五次後 |
| --- | --- | --- | --- |
| 規則形狀，0 輔助 | 5 MB | 27 MB | 29 MB |
| 規則形狀，26 輔助 | 7 MB | 31 MB | 32 MB |
| 規則形狀，26 輔助，`--keep-calls` | 7 MB | 90 MB | 93 MB |
| 規則形狀，混合週期，26 輔助 | 7 MB | 26 MB | 27 MB |
| 一個請求點、40 條呼叫路徑、四個值 | 7 MB | 73 MB | 74 MB |

編譯時每條呼叫路徑各有一支程式：390 條路徑時編譯約 2.7 秒、108 MB，超過 400 條就拒絕（實際上 40 個請求的上限會先擋下）。

## M3 的規則所需範圍（請求裡的請求、物件、`calc_bars_count`、時鐘、表格）的驗證結果（2026-12-23）

最終輪全部用同一個執行檔（sha256 前 16 碼 `ff501522cd2c34b2`），它就是目前原始碼的建置結果。參考是 96085b01 的伺服器版（`--runtime server`）。每支腳本 Rust 都跑兩次（預設與 `--keep-calls`）；比對圖形的值與顏色、模型（含表格）、紀錄、錯誤文字與讀取的資料。

| 項目 | 結果 |
| --- | --- |
| 主產生器（`fuzz-m3.mjs --generator gen-m3c.mjs --seed 9701`，2,000 支，圖 `1D:30`／`60:50`） | 相同 1,523／1,501、相同錯誤 379／397、不支援 98／102、**不同 0**；開關不同 0 |
| 密集版（`gen-m3c-dense.mjs --seed 9702`，2,000 支，圖 `60:40`／`1D:25`） | 相同 1,583／1,587、相同錯誤 215／226、不支援 202／187、**不同 0**；開關不同 0 |
| 新種子 `--seed 9711`（100 支，圖 `1D:30`／`60:50`／`15:90`／`1W:8`） | 相同 76／73／74／79、相同錯誤 21／24／23／18、不支援 3／3／3／3、**不同 0**；開關不同 0 |
| 新種子 `--seed 9712`（同上） | 相同 72／72／71／75、相同錯誤 25／25／26／22、不支援 3／3／3／3、**不同 0**；開關不同 0 |
| 每支換新的工作程式（`--recycle 1 --seed 9713`，80 支），代號資料與行事曆年份的讀取也比 | 相同 58／57、相同錯誤 16／17、不支援 6／6、**不同 0**；開關不同 0 |
| `for … in` 裡的請求，專用隨機腳本 240 支，圖 `60:40`／`1D:25`／`1W:6` | 相同 240／240／240、相同錯誤 0／0／0、不支援 0／0／0、**不同 0**；開關不同 0 |
| 沒人讀的請求，手寫 14 支（圖 `60:40`／`1D:25`／`1W:6`）、22 支（圖 `60:80`／`1D:25`） | 相同 12／12／12、相同錯誤 2／2／2、不支援 0／0／0、**不同 0**；開關不同 0；相同 12／13、相同錯誤 10／9、不支援 0／0、**不同 0**；開關不同 0 |
| 矩陣（`grid-m3.mjs` 3,275 支，圖 `1D:10`） | 相同 3,159、相同錯誤 0、不支援 116、**不同 0**；開關不同 0 |
| B 期回歸（`gen-m3b.mjs --seed 9721`，500 支） | 相同 423／422、相同錯誤 53／54、不支援 24／24、**不同 0**；開關不同 0 |
| A 期回歸（`gen-m3a.mjs --seed 9722`，500 支） | 相同 296／284、相同錯誤 149／161、不支援 55／55、**不同 0**；開關不同 0 |
| L3：主產生器（種子 9733、9735，2,500 支） | 6,886 個切片，相同 6,886、**不同 0** |
| L3：密集版（種子 9734、9736，2,500 支） | 9,906 個切片，相同 9,906、**不同 0**；43 支有沒人呼叫的函式，請求數對不起來，沒有比；6 個的第一條路在 Rust 不存在（那個請求沒人讀，不會做），沒有比 |
| L3：A、B 期產生器（種子 9731、9732，各 500 支） | 2,333 個切片，相同 2,333、**不同 0** |
| L3：矩陣 3,275 支、`for … in` 240 支 | 4,178 個切片，相同 4,178、**不同 0** |
| L3：testdata 裡呼叫 `request.security()` 的 v6 腳本 265 支 | 1,421 個切片，相同 1,421、**不同 0** |
| 同上 265 支的結果（`corpus-m3.mjs`） | 支援 **102 支（B 期 23 支）**：相同 79、相同錯誤 23、**不同 0** |
| testdata 整個語料（`corpus-phase1.mjs`） | 1,237 支 v6 腳本中支援 **621 支（B 期 524 支）**：相同 620、無法比較 1（故意跑太久的腳本）、**不同 0** |
| 型別破壞（`type-fuzz.mjs --count 1500`） | 相同 283、相同錯誤 647、不支援 569、無法比較 1、**不同 0** |
| M2 第 1 階段回歸（種子 9741，300 支；edge／synthetic／math 擷取，前兩組另比 L2） | 相同 283／283／283、相同錯誤 17／17／17、不支援 0／0／0、**不同 0**；L2 **0 不同** |
| M2 第 2、3 階段回歸（種子 9742，300 支；edge／synthetic） | 相同 264／269、相同錯誤 18／16、不支援 9／9、**不同 0**、無法比較 9／6；L2 **0 不同** |
| 同上，math 擷取（7,859 根） | **只跑完前 200 支**（為了讓出電腦而停下）：相同 176、相同錯誤 12、不支援 9、**不同 0**、無法比較 3；其餘待補跑。較早的執行檔（`5ff4c2e53910a7be`）300 支全部跑過，0 不同，連 L2 |
| M2 第 4 階段回歸（種子 9743，300 支；edge／synthetic／math 擷取，前兩組另比 L2） | 相同 237／242／241、相同錯誤 33／31／31、不支援 20／20／20、**不同 0**、無法比較 10／7／8；L2 **0 不同** |
| M2 第 5 階段回歸（種子 9744，300 支；edge／synthetic／math 擷取，前兩組另比 L2） | 相同 198／208／204、相同錯誤 66／59／62、不支援 29／27／28、**不同 0**、無法比較 7／6／6；L2 **0 不同** |
| M2 第 6 階段回歸（種子 9745，300 支；edge／synthetic／math 擷取，前兩組另比 L2） | 相同 186／194／193、相同錯誤 58／55／56、不支援 51／47／47、**不同 0**、無法比較 5／4／4；L2 **0 不同** |
| M2 第 7 階段回歸（種子 9746，300 支；edge／synthetic／math 擷取，前兩組另比 L2） | 相同 243／245／245、相同錯誤 43／43／43、不支援 12／11／11、**不同 0**、無法比較 2／1／1；L2 **0 不同** |
| M2 第 8 階段回歸（種子 9747，300 支；edge／synthetic／math 擷取，前兩組另比 L2） | 相同 188／191／191、相同錯誤 75／75／75、不支援 33／34／34、**不同 0**、無法比較 4／0／0；L2 **0 不同** |
| 固定案例（`m3a` 52、`m3b` 302、`m3c` 185、`m3-review` 67、`m3-tv` 51、`phase8` 754 支） | 與 JavaScript 引擎完全相同（`cargo test` 重播；`--keep-calls` 亦同） |
| `m3c-cases.txt` 後來加的 35 支（f16～f18、「a request nobody reads」32 支） | **還沒固定進 `m3c-cases.json`，`cargo test` 還沒重播**；同樣的腳本已用對照工具比過，0 不同。補做：`node pine-rs/tools/pin-m3.mjs pine-rs/pine-host/tests/m3c-cases.txt`，再跑 `cargo test -p pine-host` |
| `cargo test --workspace`、`clippy -D warnings`、`fmt --check` | 236 個測試通過、0 失敗、1 略過（需要外部向量檔）；其餘通過 |

`gen-m3c.mjs` 兩千支裡的五十種寫法各出現 33～274 次（`--stats`）。不支援的前四名：腳本會整份重跑（共用較長的 `calc_bars_count`）時，物件或集合從沒有視窗的請求取回（96 支次）、運算元是畫圖函式做的值（64）、有畫圖又用負的 `calc_bars_count`（26）、同一個位置有時帶有時不帶 `calc_bars_count`（14）。

`for … in` 的 240 支與手寫案例的腳本不在版本庫；代表性的寫法在 `m3c-cases.txt`（f01～f18、「a request nobody reads」）。

用過的種子：9101、9102、9201、9202、9301～9305、9401～9405、9501、9511、9512、9521、9522、9531～9534、9601、9602、9701、9702、9711～9713、9721、9722、9731～9736、9741～9747、9811。下一期請用新的，才會碰到新的組合。

重跑整輪（約兩小時，三個程序）：表格裡的指令各加 `--rust-host <執行檔> --out <暫存目錄>`；M2 各階段是 `fuzz-phase23.mjs --generator gen-phaseN.mjs --count 300 --seed <種子> --runtime server`，L2 再加 `--trace --bars edge:400,synthetic:400:3`（math 擷取有 7,859 根，連軌跡一起比要三倍時間）。

### 速度（`bench-m3.mjs`，每項 5 次取中位數，毫秒，固定在效能核心）

**規則 8、10 的形狀**（`--nested`：一分鐘的請求裡再請求 5 分、15 分、日，三個日線請求，一個視窗 200 根、傳回物件的 240 分請求，一張表格；`--bars 150000 --minutes 60000`）。2026-12-23 17:09 量，每項 5 次，當時資料庫約占兩個核心：

| 圖表日 K | 一分鐘根數 | JavaScript | Rust | 倍數 | 等資料／讀取／請求的 K 棒／圖表／編譯／模型 | 其中請求裡的請求 |
| --- | --- | --- | --- | --- | --- | --- |
| 60 | 21,730 | 1,084 | 145 | 7.5 | 6.7／4.2／123／0.9／7.6／0.3 | 20 |
| 240 | 60,000 | 2,659 | 398 | 6.7 | 25／13／339／3.0／7.9／1.0 | 53 |
| 500 | 60,000 | 2,933 | 525 | 5.6 | 30／15／437／4.6／7.9／2.0 | 117 |

記憶體最高：`pine-host` 36 MB，Node（JavaScript 引擎加上對照工具與行情）878 MB。

**B 期用的形狀**（`--rule 1 --helpers 0 --days 60`，八個請求點，一分鐘 21,730 根，3 次）：JavaScript 11,331、Rust 798（請求的 K 棒 776）。新的切片規則讓沒人讀的請求也要做，B 期時同一支是 215。

這兩張表的執行檔是 `31da8afc1d15e423`，還沒有「沒人讀的請求只跑可能失敗的部分」（DESIGN-M3.md §M14.3）。加上之後只單獨量過 Rust（3 次，沒有固定核心）：B 期的形狀 786 → 297（請求的 K 棒 763 → 273），`--nested` 60 日 188 → 175。**最後執行檔的正式速度表、規則 2 的形狀（`--nested --window 6000`）都還沒量**，要等電腦空閒。

## M3 的 D 期與其餘（帶設定的代號、留空、K 棒裡的 K 棒、固定的請求、時區）的驗證結果（2026-12-24）

最終輪全部用同一個執行檔（sha256 前 16 碼 `64025dc72146e907`），它就是目前原始碼的建置結果。參考是 96085b01 的伺服器版（`--runtime server`）。每支腳本 Rust 都跑兩次（預設與 `--keep-calls`）；比對圖形的值與顏色、模型、紀錄、錯誤文字與讀取的資料。

| 項目 | 結果 |
| --- | --- |
| 主產生器（`fuzz-m3.mjs --generator gen-m3d.mjs --seed 10201`，2,000 支，圖 `1D:30`／`60:40`） | 相同 1,446／1,439、相同錯誤 457／464、不支援 97／97、**不同 0**；開關不同 0 |
| 新種子 `--seed 10206`（1,000 支，圖 `15:60`／`1W:12`） | 相同 723／755、相同錯誤 228／197、不支援 49／48、**不同 0**；開關不同 0 |
| 新種子 `--seed 10202`（300 支，圖 `5:50`／`1W:10`／`1M:4`／`240:30`） | 相同 223／232／237／228、相同錯誤 61／52／47／56、不支援 15／15／15／15、**不同 0**、無法比較 1／1／1／1；開關不同 0 |
| 每支換新的工作程式（`--recycle 1 --seed 10203`，80 支，圖 `1D:30`／`60:40`），代號資料與行事曆年份的讀取也比 | 相同 59／63、相同錯誤 17／14、不支援 4／3、**不同 0**；開關不同 0 |
| 較早的執行檔（同一套規則，時區以前），種子 10103、10105、10106（1,900 支，兩種圖各一次） | **不同 0**（10103 第一次跑出兩個錯，改好後重跑） |
| D 期矩陣（`grid-m3d.mjs` 4,883 支，圖 `1D:30`／`60:40`／`1W:8`／`1M:3`／`5:60`） | 相同 4,858／4,858／4,858／4,862／4,853，其餘都是相同錯誤（25／25／25／21／30）、不支援 0、**不同 0**；開關不同 0 |
| 矩陣（`grid-m3.mjs` 3,275 支，圖 `1D:10`） | 相同 3,159、相同錯誤 0、不支援 116、**不同 0**（與上一期相同）；開關不同 0 |
| 請求上限（手寫 131 支，39～65 個請求：一般、陣列、混合、無效代號、函式、迴圈、巢狀；`--limit 40`／`64`，圖 `1D:10`） | 相同 56／113、相同錯誤 75／18、不支援 0、**不同 0** |
| 時區：`zones.txt` 的 583 個名稱 × 1,525 個隨機時刻（1901～2037 年的 `timestamp()`，1901～2015 年的 `hour()` 等八個欄位） | 98 支腳本 98 相同、**不同 0** |
| 時區：22 個時區每年的換日前後、時段、週月（656 支，圖 `1D:6`／`60:30`） | 相同 540／540、相同錯誤 4／4、不支援 112／112（1890 年前、2040 年後、`str.format_time()`、週的時段）、**不同 0** |
| C 期主產生器回歸（`gen-m3c.mjs --seed 10213`，500 支，圖 `1D:30`／`60:50`） | 相同 389／373、相同錯誤 96／111、不支援 15／16、**不同 0**；開關不同 0 |
| C 期密集版回歸（`gen-m3c-dense.mjs --seed 10214`，500 支，圖 `60:40`／`1D:25`） | 相同 400／400、相同錯誤 50／52、不支援 50／48、**不同 0**；開關不同 0 |
| B 期回歸（`gen-m3b.mjs --seed 10212`，500 支，圖 `1D:30`／`60:50`） | 相同 424／435、相同錯誤 53／42、不支援 23／23、**不同 0**；開關不同 0 |
| A 期回歸（`gen-m3a.mjs --seed 10211`，500 支，圖 `1D:30`／`60:50`） | 相同 268／254、相同錯誤 189／203、不支援 41／41、**不同 0**、無法比較 2／2；開關不同 0 |
| L3：D 期產生器（種子 10221，1,000 支）、D 期矩陣 4,883 支 | 2,723 與 5,058 個切片，**全部相同**；2 支有沒人呼叫的函式，請求數對不起來，沒有比 |
| L3：C 期主產生器（10222）、密集版（10223）、B 期（10224），各 500 支；矩陣 3,275 支 | 1,417、1,956、1,386、3,486 個切片，**全部相同**；密集版 10 支請求數對不起來，沒有比 |
| L3：A 期產生器（10225，500 支） | 936 個切片，935 相同；**1 個只有內部變數的編號不同**（`__loopValue_1` 與 `_2`，函式被兩種型別呼叫；上線中的執行檔也一樣，值相同） |
| L3：testdata 裡有這兩種請求的 v6 腳本 339 支 | 2,359 個切片，**全部相同** |
| 同上 339 支的結果（`corpus-m3.mjs`） | 支援 **275 支**（上一期 265 支裡 102 支）：相同 222、相同錯誤 53、**不同 0** |
| testdata 整個語料（`corpus-phase1.mjs --runtime server`） | 1,237 支 v6 腳本中支援 **799 支（上一期 621 支）**：相同 798、無法比較 1（故意跑太久的腳本）、**不同 0**。這個工具只有擷取的 K 棒，要讀別的行情的腳本兩邊都停在同一個錯誤，那些的值由上一列比 |
| M2 各階段回歸（`gen-phase1`、`23`、`4`、`5`、`6`、`7`、`8`，種子 10231～10237，各 200 支；edge／synthetic，連 L2） | 相同 185／185、176／177、154／154、122／127、124／128、161／162、115／119；相同錯誤 15／15、11／11、26／26、41／39、43／42、32／31、58／57；不支援 0、8、16、31／29、29／26、6、24；無法比較 0、5／4、4、6／5、4、1、3／0；**不同 0**，L2 **0 不同** |
| 同上，math 擷取 7,859 根（種子 10247～10253，各 100 支） | 相同 92、85、76、59、62、78、56；相同錯誤 8、8、14、24、21、16、34；不支援 0、6、7、14、14、4、10；無法比較 0、1、3、3、3、2、0；**不同 0** |
| 固定案例（`m3d` 168 支，另有 `m3a`、`m3b`、`m3c`、`m3-review`、`m3-tv`、`phase8`） | 與 JavaScript 引擎完全相同（`cargo test` 重播；`--keep-calls` 亦同） |
| `cargo test --release`、`clippy --all-targets -D warnings`、`fmt --check` | 246 個測試通過、0 失敗、1 略過（需要外部向量檔）；其餘通過 |

主產生器的不支援（約 5%）都是語言核心還沒有的寫法或刻意放的錯（把物件陣列傳給 `array<float>` 參數、畫圖函式做的值、函式裡對全域變數賦值）；D 期的寫法本身沒有一種不支援。`--stats` 裡每種寫法至少出現 10 次。

**這一輪找到的一個舊錯**：全域變數的值來自函式呼叫（`r = f(close)`），而且只在「會提出請求的函式」裡用到它的歷史（`r[3]`）時，請求的切片給 na（DESIGN-M3.md §M15.4）。上線中的執行檔就有這個錯；C 期的兩個產生器沒有寫過這種句子。

要注意的事：`pin-m3.mjs` 重做 `m3d` 要加 `--long`；`dynamic_requests = false` 的腳本，圖表的程式與重播的程式可能是同一支，`slices-m3.mjs` 已經會分辨。`zones.txt` 是用這台電腦的 Node（時區規則 2024b）寫的，**正式環境的 Node 還沒用 `zones.mjs --check` 核對**。

用過的種子：10001、10101～10106、10201～10203、10206、10211～10214、10221～10225、10231～10237、10247～10253。下一期請用新的。

### 速度（`bench-m3.mjs`，中位數，毫秒，固定在效能核心）

改動前的執行檔（`1b52a98c48b46634`，`decc4a23` 的原始碼）與這一期的輪流各跑兩次，2026-12-24 清晨 6 時，沒有其他工作。`--nested --bars 150000 --minutes 60000 --days 60,240,500`，每項 5 次：

| 圖表日 K | 一分鐘根數 | JavaScript | 改動前 | 這一期 |
| --- | --- | --- | --- | --- |
| 60 | 21,730 | 1,813～2,133 | 242、258 | 220、228 |
| 240 | 60,000 | 4,491～4,833 | 684、681 | 736、650 |
| 500 | 60,000 | 4,933～5,356 | 731、751 | 717、793 |

`--rule 1 --helpers 0 --days 60`（3 次）：JavaScript 18,670／19,316、改動前 510、這一期 496。沒有變慢（同一個執行檔兩次就差 1～13%）。這次兩個引擎的絕對時間都比 12-23 量的慢 1.4～1.9 倍，倍數相同（6～9 倍），是電腦當時的狀態，不是程式。

## M4 第一部分（畫圖物件、輸出、語言核心的零星項目）的驗證結果（2026-12-24）

最終輪全部用同一個執行檔（sha256 前 16 碼 `89ed98e9c4799c82`）。從同一份原始碼重新建置兩次，與它各只差 24 個位元組，都是連結程式寫進去的時間與除錯識別碼，程式碼相同。參考是 96085b01 的伺服器版（`--runtime server`）。每支腳本 Rust 都跑兩次（預設與 `--keep-calls`）；比對圖形的值與顏色（蠟燭是四個價格）、模型（標籤、線、框、填色、折線、表格的每個屬性）、紀錄、錯誤文字與讀取的資料。

| 項目 | 結果 |
| --- | --- |
| 主產生器（`fuzz-m3.mjs --generator gen-m4a.mjs --seed 11021`，2,000 支，圖 `1D:30`／`60:40`） | 相同 1,530／1,533、相同錯誤 275／271、不支援 194／195、**不同 0**、無法比較 1／1；開關不同 0 |
| 新種子 `--seed 11041`（500 支，圖 `15:60`／`1W:12`） | 相同 371／375、相同錯誤 67／65、不支援 62／60、**不同 0**；開關不同 0 |
| 新種子 `--seed 11042`（300 支，圖 `5:50`／`1M:4`／`240:30`） | 相同 230／239／230、相同錯誤 29／20／29、不支援 41／41／41、**不同 0**；開關不同 0 |
| 每支換新的工作程式（`--recycle 1 --seed 11043`，80 支，圖 `1D:30`／`60:40`），代號資料與行事曆年份的讀取也比 | 相同 55／54、相同錯誤 14／14、不支援 11／12、**不同 0**；開關不同 0 |
| 矩陣 `methods`（`grid-m4a.mjs` 4,200 支，圖 `1D:12`／`60:30`） | 相同 3,825／3,825、相同錯誤 26／26、不支援 349／349、**不同 0**；開關不同 0 |
| 矩陣 `create`（662 支，圖 `1D:30`／`60:30`） | 相同 638／638、相同錯誤 4／4、不支援 20／20、**不同 0**；開關不同 0 |
| 矩陣 `counts`（280 支）、`outputs`（179 支），圖 `1D:12`／`60:30` | 相同 264／264 與 179／179、相同錯誤 16／16 與 0、不支援 0、**不同 0**；開關不同 0 |
| 矩陣 `core`（2,060 支，圖 `1D:25`／`60:40`） | 相同 1,613／1,613、相同錯誤 372／372、不支援 75／75、**不同 0**；開關不同 0 |
| 矩陣回歸（`grid-m3.mjs` 3,275 支，圖 `1D:10`） | 相同 3,175（上一期 3,159）、相同錯誤 0、不支援 100、**不同 0**；開關不同 0 |
| 矩陣回歸（`grid-m3d.mjs` 4,883 支，圖 `1D:30`／`60:40`／`1W:8`） | 各為相同 4,858、相同錯誤 25、不支援 0、**不同 0**；開關不同 0 |
| M3 各產生器回歸（`gen-m3a`、`b`、`c`，種子 11011～11013，各 300 支，圖 `1D:30`／`60:50`） | 相同 173／172、258／261、235／233；相同錯誤 112／113、29／26、56／58；不支援 15、13、9；**不同 0**；開關不同 0 |
| 同上（`gen-m3c-dense` 種子 11014，圖 `60:40`／`1D:25`；`gen-m3d` 種子 11015，圖 `1D:30`／`60:40`），各 300 支 | 相同 247／248、214／219；相同錯誤 39／41、70／65；不支援 14／11、16／16；**不同 0**；開關不同 0 |
| M2 各階段回歸（`gen-phase1`、`23`、`4`、`5`、`6`、`7`、`8`，種子 11001～11007，各 200 支；edge／synthetic，連 L2） | 相同 183／183、168／169、152／155、141／142、126／127、174／177、111／112；相同錯誤 17／17、19／18、24／24、38／38、49／48、19／21、59／59；不支援 0、4、10、16／15、21、5／1、28／29；無法比較 0、9、14／11、5、4、2／1、2／0；**不同 0**，L2 **0 不同** |
| L3：`gen-m3a`、`b`、`c`、`c-dense`、`d`、`gen-m4a`（種子 11031～11036，各 300 支） | 567、859、868、1,363、899、337 個切片，**全部相同**（其中 96 處有就地呼叫，也相同）；4 支與 1 支請求數對不起來，沒有比 |
| L3：矩陣 `grid-m3`（3,275 支）、`grid-m3d`（4,883 支）、`grid-m4a` 的 `core`（2,060 支） | 3,502、5,058、23 個切片，**全部相同** |
| testdata 裡有這兩種請求的 v6 腳本 339 支（`corpus-m3.mjs`） | 支援 **285 支**（上一期 275 支）：相同 232、相同錯誤 53、**不同 0** |
| testdata 整個語料（`corpus-phase1.mjs --runtime server`） | 1,237 支 v6 腳本中支援 **943 支（上一期 799 支）**：相同 941、**不同 0**、無法比較 2（一支故意跑太久；一支把文字切在表情符號中間，執行期拒絕，T88） |
| 固定案例（`m4a` 630 支、`m3d-review` 91 支，另有 `m3a`、`m3b`、`m3c`、`m3d`、`m3-review`、`m3-tv`、`phase8`） | 與 JavaScript 引擎完全相同（`cargo test` 重播；`--keep-calls` 亦同） |
| `cargo test --workspace --release`、`clippy --all-targets -D warnings`、`fmt --check` | 253 個測試通過、0 失敗、1 略過（需要外部向量檔）；其餘通過 |

主產生器的不支援大多是語言核心還沒有的寫法與刻意放的錯；依次數排序的清單在 DESIGN.md §3「M4, first part」。產生器裡每種寫法在 2,000 支裡出現 4～125 次（`--stats`），出現少的由矩陣逐一列舉。

**每種檢查各找到什麼**：

- 主產生器與新種子：迴圈變數、`:=` 指定的迴圈、`nz(x, undefined)`、讀取多寡（種子 777006、777007、777009、888015）。
- 矩陣：已刪除的表格、具名引數、來源 × 方法的寫法（鏈式呼叫、內建函式的結果、歷史）。
- 手寫與仿真實腳本：`switch` 分支內區域變數當具名引數、欄位裡的集合沒有給值、`for` 標頭的比較。
- 語料：文字切在一個字元中間（T88），以前默默換成 U+FFFD，現在執行期回報不支援。
- 工具本身：`slices-m3.mjs` 第一次跑新的產生器時不認得就地呼叫（見下）。

**工具的改動**（都是認得新東西或比得更細，沒有放寬）：

- `diff-run.mjs`：線、框、填色、折線的編號和標籤、表格一樣，先整批平移對齊再比（JavaScript 工作程式的計數器跨腳本累加）；每一種各一個平移量，對不齊就照原樣比，會報不同。填色的兩條線跟著填色的編號。蠟燭的值是四個價格的陣列，逐項比。
- `engine-oracle.cjs`：原始圖形裡的陣列值送出四個價格，以前只送 `<object>`。
- `engine-oracle.cjs`：JavaScript 讀到行事曆年份後會把整支腳本重跑一次，逐根紀錄（L2）改成從頭記；以前兩次接在一起（`gen-phase8.mjs` 種子 11007 第 20 支報 800 對 400 根）。
- `pin-m3.mjs`：檔名以 `m4` 開頭的案例另外固定模型裡的六種物件。
- `slices-m3.mjs`：座標點與畫圖物件的方法就地呼叫，兩邊各自數出每個函式呼叫了哪些、幾次再比（以前沒有這一項）；`syminfo.prefix()` 在 JavaScript 文字裡的內部名稱；迴圈當值時 Rust 文字在 `return` 後面多一句永遠走不到的 `return null`；`box(na)` 這類轉型與 `int()` 一樣不列。

用過的種子：777001～777012、888001～888037（開發中）、11001～11007、11011～11015、11021、11031～11036、11041～11043（最終輪）。下一期請用新的。

### 速度（`bench-m3.mjs --nested`，中位數，毫秒）

改動前的執行檔（`64025dc72146e907`）與這一期的輪流各跑兩次，2026-12-24 13:18，只有這一項工作在跑、沒有固定核心，每項 3 次（盤中的短測；`--days 500` 與每項 5 次的完整測速還沒做）：

| 圖表日 K | 一分鐘根數 | JavaScript | 改動前 | 這一期 |
| --- | --- | --- | --- | --- |
| 60 | 21,730 | 1,073～1,088 | 142、145 | 142、148 |
| 204 | 59,890 | 2,460～2,692 | 354、387 | 384、367 |

沒有變慢（同一個執行檔兩次就差 2～9%）。畫圖物件很多時（六萬根，每根一條線、一個方塊、一個標籤、一個填色）：JavaScript 10.6 秒、Rust 1.6 秒；每根寫 25 格表格時兩者差不多（4.9 與 5.4 秒），時間在 `str.tostring()`，改動前的執行檔也一樣。

### M4 第一部分的審查（2026-12-24 下午）

- 手寫 134 支（67 種 × 兩種 `indicator()`）與新種子 541001～541003 找到一個錯：`var` 物件的欄位歷史（`o.f[1]`）寫在 `if`、迴圈、`switch` 裡面時，紀錄只在那個區塊有執行的 K 棒才記，讀到 na 或錯的一根（種子 541001 的第 333 支）。上線中的引擎（`ecce6046`）也有。已修（T97），案例在 `m4a-review-cases.txt`（177 支）。
- 修正後的新種子 542001～542006（1,450 支）：**不同 0**。
- 已知的不同（JavaScript 錯，Rust 維持正確值）：`T.new(x)` 只給一個引數、`x` 是畫圖物件、`T` 又有欄位和它的屬性同名（`box` 的 `top`、`line` 的 `x1`、`color`）時，JavaScript 把 `x` 當成具名引數，物件的欄位變成 na。

## M4 第二部分（財報、盈餘、股利、分割、匯率、總體經濟的請求）的驗證結果（2026-12-24）

最終輪全部用同一個執行檔（sha256 前 16 碼 `a272ae0062fb5065`，和最後的原始碼建置出來的逐位元組相同）。參考是 96085b01 的伺服器版。每支腳本 Rust 都跑兩次（預設與 `--keep-calls`）。資料的讀取（`events`、`seed`）逐筆比種類、參數、次數與次序；K 棒的讀取仍比集合。假資料在 `events.cjs`。

| 項目 | 結果 |
| --- | --- |
| 主產生器（`gen-m4b.mjs --seed 21021`，2,000 支，圖 `1D:30`／`60:40`） | 相同 1,434／1,446、相同錯誤 495／484、不支援 71／70、**不同 0**；開關不同 0 |
| 新種子 `--seed 21051`（500 支，圖 `15:60`／`1W:12`） | 相同 361／369、相同錯誤 122／114、不支援 17／17、**不同 0**；開關不同 0 |
| 新種子 `--seed 21052`（300 支，圖 `5:50`／`1M:4`／`240:30`） | 相同 212／217／214、相同錯誤 80／75／78、不支援 8／8／8、**不同 0**；開關不同 0 |
| 矩陣 `data`（1,560 支，以下各組的圖都是 `1D:30`／`60:40`） | 相同 1,104／1,104、相同錯誤 438／438、不支援 18／18、**不同 0** |
| 矩陣 `written`（1,416 支） | 相同 1,001／1,001、相同錯誤 380／380、不支援 35／35、**不同 0** |
| 矩陣 `place`（774 支） | 相同 684／684、相同錯誤 79／79、不支援 11／11、**不同 0** |
| 矩陣 `prices`（1,985 支） | 相同 1,551／1,577、相同錯誤 378／352、不支援 56／56、**不同 0** |
| 矩陣 `tickers`（1,020 支） | 相同 585／642、相同錯誤 428／371、不支援 7／7、**不同 0** |
| 矩陣 `order`（2,136 支） | 相同 945／954、相同錯誤 1,187／1,178、不支援 3／3、**不同 1／1**：只差讀取，數值相同，見下 |
| 矩陣 `effects`（1,456 支） | 相同 1,456／1,456、**不同 0** |
| 矩陣 `seeds`（697 支） | 相同 496／496、相同錯誤 201／201、**不同 0** |
| 矩陣回歸 `grid-m3`（3,275 支，圖 `1D:10`）、`grid-m3d`（4,883 支，圖 `1D:30`／`60:40`） | 相同 3,175 與 4,858／4,858、相同錯誤 0 與 25／25、不支援 100 與 0、**不同 0** |
| 矩陣回歸 `grid-m4a`（7,381 支，圖 `1D:12`；`methods`、`create`、`counts`、`outputs`、`core`） | 相同 3,825、638、264、179、1,613；相同錯誤 26、4、16、0、372；不支援 349、20、0、0、75；**不同 0** |
| M3、M4 各產生器回歸（`gen-m3a`、`b`、`c`、`c-dense`、`d`，種子 21111～21115，各 300 支；`gen-m4a`，種子 21121，500 支；各兩種圖） | 相同 181／179、249／253、231／230、255／255、216／218、379／380；相同錯誤 105／107、41／37、63／64、39／39、73／70、70／69；不支援 14、10、6、6、11／12、51；**不同 0**；開關不同 0 |
| M2 各階段回歸（`gen-phase1`、`23`、`4`、`5`、`6`、`7`、`8`，種子 21101～21107，各 200 支；edge／synthetic，連 L2） | 相同 179／179、178／179、163／163、131／137、120／126、153／154、114／116；相同錯誤 21／21、12／11、21／21、49／46、55／50、40／39、56／56；不支援 0、5、13、16／15、16、6、26／27；無法比較 0、5、3、4／2、9／8、1、4／1；**不同 0**，L2 **0 不同** |
| L3：七個產生器（種子 21131～21137，各 300 支） | 575、856、799、1,358、816、316、466 個切片，**全部相同**；2 支請求數對不起來，沒有比 |
| L3：`grid-m4b` 八組；`grid-m3`、`grid-m3d`、`grid-m4a` 的 `core` | 3,992、966、272、126、897、457、1,088、229 個切片（`data`、`effects`、`order`、`place`、`prices`、`seeds`、`tickers`、`written`）；3,502、5,058、23 個切片，**全部相同** |
| testdata 裡有任何請求的 v6 腳本 455 支（`corpus-m3.mjs`，圖 `1D:30`／`60:50`） | 支援 **420 支**：相同 363、相同錯誤 57、**不同 0** |
| testdata 整個語料（`corpus-phase1.mjs --runtime server`） | 1,237 支 v6 腳本中支援 **1,077 支（上一期 943 支）**：相同 1,075、**不同 0**、無法比較 2（和上一期同兩支）。這個工具不回答資料的讀取，那些腳本在兩邊都停在同一個錯誤；有資料的對照是上一列 |
| 固定案例（`m4b` 134 支，與以前的全部） | 與 JavaScript 引擎完全相同（`cargo test` 重播；`--keep-calls` 亦同） |
| `cargo test --workspace --release`、`clippy --all-targets -D warnings`、`fmt --check` | 257 個測試通過、0 失敗、1 略過（需要外部向量檔）；其餘通過 |

**剩下的 1 支不同**（`order-whenna-week-name`）：`x = time("W")`、`if na(x)`、裡面 `request.security("TWSE:9999", …)`，整支沒有資料請求。JavaScript 第一輪還沒有行事曆，`time("W")` 是空值，於是多讀一次那檔的 K 棒；Rust 當場讀行事曆，不讀。畫出來的值相同。改動前的執行檔也一樣（T214）；要相同就得讓每支用到 `time("W")` 的腳本都跑兩輪，沒有做。

相同錯誤偏多是刻意的：假資料裡有會失敗的讀取，`order` 有三分之一以上的組合放了會停下來的東西。

**每種檢查各找到什麼**：

- 手寫：外層忽略不存在的商品而內層商品不存在（T202）；圖上改寫請求的物件加上讀行事曆（T203）；運算式後面的引數先執行（R72）。三個都是改動前就有的錯。
- 主產生器：`dividends.future_*[1]` 仍要讀資料（T206）；`request.seed()` 失敗的讀取只有一次（T212）。
- 矩陣：資料讀取的次序（`math.max(dividends.future_amount, …)`）、時間還是空值的那一輪（T214）；圖表視窗換算成 0 根時，空的來源名稱仍要報錯（第一輪最終矩陣找到，修正後整輪重跑）。
- 語料：沒有新的錯。

**工具的改動**（都是認得新東西或比得更細，沒有放寬）：

- `market.cjs`：`answers()` 多一個引數，回答資料的讀取與兩種代號；沒有給就和以前一樣。
- `fuzz-m3.mjs`：多比資料讀取的次序與次數；JavaScript 讀過資料或行事曆之後換一個新的工作程式（它會記住讀過的東西，下一支就少跑一輪，比不出讀取）。
- `corpus-m3.mjs`：從兩種請求擴大到有任何 `request.*` 或 `future_*` 的腳本（339 → 455 支），也回答並比對資料的讀取。
- `pin-m3.mjs`、`m3a.rs`：`m4b` 開頭的案例另外固定資料讀取的次序，每個案例一個新的工作程式。
- `slices-m3.mjs`：切片以「最後一個請求的運算元」認，不再以最後一句認：運算式後面的引數（`currency = input.string(…)`）也是一句，以前會說 JavaScript 沒有這個切片。
- 測試裡拿「當時不支援」的寫法當例子的（`phase8.rs`、`protocol.rs`、`m3a.rs`、`m3c.rs`）換成仍不支援的。

審查（2026-12-25）：手寫 185 支（`m4b-review-cases.txt`，每種資料請求 × `if`、`switch`、迴圈、函式、`var`、物件欄位、陣列、`ta.*`、歷史、請求的運算元，加上幣別、`gaps`、`lookahead`、不存在的商品）在 `1D:60`、`60:60`、`1W:12` 都與 JavaScript 引擎相同；新種子 543001（350 支，`1D:45`／`60:55`）、543002（250 支，`15:50`／`1M:4`）與 `gen-m4a` 的 543003（200 支，`1D:30`）**不同 0**。

用過的種子：543001～543003（審查）、21001～21003、21010（開發中）、21021、21041、21042、21051、21052、21101～21107、21111～21115、21121、21131～21137。下一期請用新的。

### 速度

`bench-m3.mjs --nested` 的腳本，日 K 圖、一分鐘 K 的請求，改動前（由 `feac2e47` 建置，`518e15831f84c2d2`）與最終的執行檔在同一次裡一支一支輪流跑，各 15 次，毫秒（中位數／最小）：

| 圖表日 K | 改動前 | 這一期 |
| --- | --- | --- |
| 60 | 199／180 | 206／180 |
| 240 | 619／569 | 623／553 |

完整的 `bench-m3.mjs --nested --days 60,240,500 --runs 5`，兩個執行檔輪流各兩次（22:47，沒有固定核心；行情只到 204 日，後兩列是同一件事）：

| 圖表日 K | 一分鐘根數 | JavaScript | 改動前 | 這一期 |
| --- | --- | --- | --- | --- |
| 60 | 21,730 | 1,287～1,659 | 160、160 | 171、205 |
| 204 | 59,890 | 3,021～4,266 | 464、491 | 418、527 |
| 204 | 59,890 | 3,257～3,682 | 450、477 | 418、436 |

這種跑法同一個執行檔前後就差一到三成（205 那一次 JavaScript 也慢了三成）；一支一支輪流的那張表才看得出差別，最小值相同，沒有變慢。

腳本有資料請求時，兩個引擎都要整支重跑（JavaScript 會留用一部分請求的結果，Rust 不會）：同一支加一個 `request.financial()`，JavaScript 5,267、Rust 1,126 毫秒，倍數比沒有資料時小。

## M5（策略函式）的驗證結果（2026-12-25）

最終輪全部用同一個執行檔（sha256 前 16 碼 `419a0666407d75c5`，和最後的原始碼建置出來的逐位元組相同）。參考是 96085b01 的伺服器版。每支腳本 Rust 都跑兩次（預設與 `--keep-calls`）。除了以前比的東西，**每一次執行都比每根 K 棒收盤後的經紀狀態**：帳戶的 23 個數字、每張等候中的訂單（16 欄）、每筆未平倉交易（10 欄）、帳本，以及當根平倉的每筆交易（19 欄），另外比模型的 `trades` 與策略的屬性清單。

`--orders` 的行情（`market.cjs` 的 `days`）有整天鎖漲停或跌停、開盤跳空 2～7%、劇烈震盪（同一根同時碰到停利與停損）、整天沒有成交、停牌；四檔：跳動 0.5 的股票、跳動 0.05 且一張 1,000 股的低價股、美元計價的股票、每點 50 元的期貨；日 K 50 根與 10／30／60 分 K 90 根。每支輪流取一張日 K、一張分 K。

| 項目 | 結果 |
| --- | --- |
| 主產生器（`fuzz-m3.mjs --orders --generator gen-m5.mjs --seed 31001`，2,000 支，每支兩張圖） | 4,000 次：相同 3,556、相同錯誤 303、不支援 141、**不同 0**；開關不同 0 |
| 新種子 `--seed 31051`（500 支，`--orders`） | 1,000 次：相同 883、相同錯誤 89、不支援 28、**不同 0**；開關不同 0 |
| 新種子 `--seed 31052`（300 支，一般行情，圖 `15:60`／`1W:12`／`1M:4`） | 900 次：相同 767、相同錯誤 97、不支援 36、**不同 0**；開關不同 0 |
| 矩陣 `arguments`（每個下單函式 × 每個引數，1,558 支，`--orders --turn`） | 3,116 次：相同 3,061、相同錯誤 55、不支援 0、**不同 0**；開關不同 0 |
| 矩陣 `pairs`（兩個引數一起，641 支，`--orders --turn`） | 1,282 次：相同 1,282、相同錯誤 0、不支援 0、**不同 0**；開關不同 0 |
| 矩陣 `both`（每個引數 × 六種執行方式 × 多空，1,212 支，`--orders --turn`） | 2,424 次：相同 2,424、相同錯誤 0、不支援 0、**不同 0**；開關不同 0 |
| 矩陣 `options`（`strategy()` 每個設定 × 八種交易方式，696 支，`--orders --turn`） | 1,392 次：相同 1,376、相同錯誤 0、不支援 16、**不同 0**；開關不同 0 |
| 矩陣 `settings`（兩個設定一起 × 八種交易方式，1,512 支，`--orders --turn`） | 3,024 次：相同 3,024、相同錯誤 0、不支援 0、**不同 0**；開關不同 0 |
| 矩陣 `risk`（風險規則 × 交易方式 × 設定，1,242 支，`--orders --turn`） | 2,484 次：相同 2,482、相同錯誤 2、不支援 0、**不同 0**；開關不同 0 |
| 矩陣 `values`（每個變數 × 讀取的位置，1,919 支，`--orders --turn`） | 3,838 次：相同 3,682、相同錯誤 0、不支援 156、**不同 0**；開關不同 0 |
| 矩陣 `trades`（每個交易函式 × 哪一筆 × 位置，2,589 支，`--orders --turn`） | 5,178 次：相同 5,178、相同錯誤 0、不支援 0、**不同 0**；開關不同 0 |
| 矩陣 `again`（成交後重算 × 腳本留下的東西，1,560 支，`--orders --turn`） | 3,120 次：相同 2,846、相同錯誤 78、不支援 196、**不同 0**；開關不同 0 |
| 矩陣 `ta`（每個有狀態的 `ta.*` × 成交後重算，2,128 支，`--orders --turn`） | 4,256 次：相同 4,256、相同錯誤 0、不支援 0、**不同 0**；開關不同 0 |
| 以前的產生器換到 `--orders` 的行情（`gen-m3a`、`b`、`c`、`d`、`gen-m4a`、`b`，種子 31141～31146，各 150 支） | 1,800 次：相同 1,317、相同錯誤 383、不支援 100、**不同 0**；開關不同 0 |
| M3 各產生器回歸（`gen-m3a`、`b`、`c`、`c-dense`、`d`，種子 31111～31115，各 300 支，各兩種圖） | 3,000 次：相同 2,329、相同錯誤 534、不支援 137、**不同 0**；開關不同 0 |
| `gen-m4a`（種子 31121）、`gen-m4b`（種子 31122）回歸，各 500 支，圖 `1D:30`／`60:40` | 2,000 次：相同 1,470、相同錯誤 369、不支援 161、**不同 0**；開關不同 0 |
| 矩陣回歸 `grid-m3`（3,275 支，圖 `1D:10`）、`grid-m3d`（4,883 支，圖 `1D:30`／`60:40`） | 13,041 次：相同 12,891、相同錯誤 50、不支援 100、**不同 0**；開關不同 0 |
| 矩陣回歸 `grid-m4a`（7,381 支，圖 `1D:12`） | 7,381 次：相同 6,519、相同錯誤 418、不支援 444、**不同 0**；開關不同 0 |
| 矩陣回歸 `grid-m4b`（11,044 支，圖 `1D:30`） | 11,044 次：相同 7,822、相同錯誤 3,091、不支援 130、**不同 1**（就是上一期的那一支，只差讀取，T214）；開關不同 0 |
| M2 各階段回歸（`gen-phase1`、`23`、`4`、`5`、`6`、`7`、`8`，種子 31101～31107，各 200 支；edge／synthetic，連 L2） | 2,800 次：相同 2,191、相同錯誤 383、不支援 170、無法比較 56、**不同 0**；L2 比 2,191 次，**0 不同** |
| L3：八個產生器（種子 31131～31138，各 300 支） | 564、812、777、1,398、913、360、515、114 個切片，相同 5,451、**不同 2**（見下）；7 支請求數對不起來，沒有比 |
| L3：`grid-m5` 的 `values`、`trades`、`again`；`grid-m4b` 八組 | 132、200、39；共 8,027 個切片，**不同 0** |
| testdata 裡有任何請求的 v6 腳本 455 支（`corpus-m3.mjs`，圖 `1D:30`／`60:50`） | 支援 **430 支（上一期 420 支）**：相同 371、相同錯誤 59、**不同 0** |
| testdata 整個語料（`corpus-phase1.mjs --runtime server`） | 1,237 支 v6 腳本中支援 **1,182 支（上一期 1,077 支）**：相同 1,180、**不同 0**、無法比較 2（和以前同兩支） |
| 固定案例（`m5` 94 支、`m5-forms` 248 支，與以前的全部） | 與 JavaScript 引擎完全相同（`cargo test` 重播；`m5` 的 `--keep-calls` 亦同） |
| `cargo test --workspace --release`、`clippy --all-targets -D warnings`、`fmt --check` | 263 個測試通過、0 失敗、1 略過（需要外部向量檔）；其餘通過 |

產生器的 `--stats`（種子 31001，2,000 支）：每種寫法 15 次以上；每個設定、每個引數的有與 `na`、`strategy` 的每個成員都出現過（最少的是 `exit(qty = na)`、`close_all(comment = na)`，各 10 次），矩陣把它們全部排過。

「相同錯誤」多半是同一個編號的訂單還在等候時換了方向（`The 'strategy.entry' call already generated an order …`），那是引擎的規則，產生器故意留了一些。

**每種檢查各找到什麼**：

- 第一次小型對照與主產生器：移植沒有算錯的地方；找到的是周邊的：`strategy.exit()` 占用圖形的編號（T219）、還沒有歷史時的計數印成 `NaN%`、`varip` 欄位在成交後重算時不還原。
- 最終輪一共跑了三次（前兩次之後都改了程式，上表是第三次）。第一次的新種子：`strategy.convert_to_account(strategy.closedtrades)`。計數是物件不是數字（T216）。順著它把約 180 種用法 × 直接、變數、歷史寫成 1,400 支探測（`tmp/rust-handover/m5/p/counts*.txt`、`getters.txt`），又找到同一類的三種：當訂單的張數或價格時等於沒有給、當線寬時是 1、當 `ta.valuewhen` 的次數時是 `undefined`。都改成拒絕，整輪重跑。這是這一期唯一算錯過值的地方，沒有上過線。
- 語料：`request.currency_rate(…, strategy.account_currency)` 用的是宣告的幣別（T218）。
- 切片比對：沒有算錯；兩個不同（`gen-m3c-dense` 種子 31134 的第 215 支、`gen-m3d` 種子 31135 的第 131 支）用改動前的執行檔與改動前的工具跑也一模一樣；後一支追過，是工具把切片配到了同一支裡的另一個請求，前一支沒有追；這兩支在五種圖上的值都和 JavaScript 相同。策略的部分：JavaScript 把取值函式提到函式外面，Rust 在原處讀，值相同。
- 手寫：`strategy.position_entry_name` 在編號是空值時是空字串。

**工具的改動**（都是認得新東西或比得更細，沒有放寬）：

- `engine-oracle.cjs`、`diff-run.mjs`、`fuzz-m3.mjs`、`corpus-m3.mjs`、`corpus-phase1.mjs`：多比經紀狀態（主機的 `--strategy`）。沒有 `strategy()` 的腳本兩邊都是 `null`。
- `fuzz-m3.mjs`：`--orders`（上面的行情）、`--turn`（矩陣的檔案也每支只取兩張圖）；Rust 逾時就換新的行程，否則它的回答會被當成下一支的（以前沒有遇過，這一期遇到一支要算好幾分鐘的腳本）。
- `market.cjs`：`days`、`tick`、`info` 三個選項，沒有給就和以前一樣。
- `pin-m3.mjs`、`m3a.rs`：`m5*` 的案例有自己的行情，另外固定交易標記與經紀狀態；圖形裡的 `-0` 以前寫成 `0`，現在照實寫（以前的案例重做後沒有改變）。
- `grid-m5.mjs`：只差大小寫的檔名在 Windows 會互相覆蓋（`"ANY"` 與 `"any"`），改成報錯。
- `slices-m3.mjs`：認得策略的呼叫。讀取 `strategy.*` 沒有副作用，兩邊放的位置不同，比「Rust 讀的 JavaScript 都有」；JavaScript 多出來的算進 `onlyJs`。沒有人讀的變數，右邊有交易函式時 JavaScript 只留下呼叫，Rust 留下整個指派，算進 `unread`。
- 測試裡拿 `strategy.*` 當「不支援」例子的（`phase1.rs`、`phase6.rs`）換成仍不支援的。

審查（2026-12-25）：手寫 345 支——交互作用 34 支、加上請求 11 支（`1D:40`、`60:60`、`15:80`、`1W:8`）、計數物件 43 支、四個策略變數與兩個文字變數 × 49 種位置 226 支、歷史位移 31 支（`m5-forms-review-cases.txt` 收了其中支援的 213 支）。新種子 47101（1,500 支，`--orders`）、47102（300 支，`15:60`／`60:50`／`1W:12`）與 `gen-m3c`、`gen-m4a`、`gen-m4b` 的 47110（各 200 支）不同 0。

- 手寫案例找到一個錯：**內建值本身當歷史位移**（`strategy.closedtrades[strategy.opentrades]`、`(close > open)[ta.tr]`、`f() => close[strategy.wintrades]`）在某些位置 JavaScript 讀到的是函式不是數字，Rust 給了那一根的值。上線中的引擎（`bf257e20`）用 `ta.*`、`math.*` 時也有。改成一律拒絕（T230）；固定案例裡原本有一支這樣寫，改成等值的 `+ 0`，釘選的結果不變。
- 修正後的執行檔（sha256 前 16 碼 `2ba918bffd04c4bd`）重跑：全部測試、嚴格檢查、格式；新種子 47201（400 支，`--orders`）不同 0；整個語料仍支援 1,182 支，不同 0。

用過的種子：1～6（開發中）、31001、31051、31052、31101～31107、31111～31115、31121、31122、31131～31138、31141～31146、47101、47102、47110、47201（審查）。下一期請用新的。

### 速度

`bench-m3.mjs --nested` 的腳本，日 K 圖、一分鐘 K 的請求，改動前（`a272ae0062fb5065`，`7c99c5f1` 的原始碼）與最終的執行檔在同一次裡一支一支輪流跑，各 15 次，毫秒（中位數／最小；沒有其他工作時量的，前後次序對調再量，差別也在 2% 以內）：

| 圖表日 K | 改動前 | 這一期 |
| --- | --- | --- |
| 60 | 214／188 | 218／186 |
| 240 | 459／451 | 467／458 |

完整的 `bench-m3.mjs --nested --days 60,240,500 --runs 5`，兩個執行檔輪流各兩次（行情只到 204 日，後兩列是同一件事）：

| 圖表日 K | 一分鐘根數 | JavaScript | 改動前 | 這一期 |
| --- | --- | --- | --- | --- |
| 60 | 21,730 | 1,182～1,954 | 152、152 | 234、212 |
| 204 | 59,890 | 2,873～4,092 | 498、532 | 404、404 |
| 204 | 59,890 | 2,863～4,206 | 506、520 | 424、444 |

這種跑法同一個執行檔前後就差三成到六成（這一期 60 日那兩次，JavaScript 也慢了五成），看上面一支一支輪流的那張。

輪流的那張看不出變慢。策略腳本（均線進出場、停利停損與移動停損、百分比張數與手續費，日 K 7,859 根、三條線）：JavaScript 177～282 毫秒，Rust 152～234 毫秒，其中真正在執行腳本與經紀模擬的是 35～52 毫秒，其餘是把模型寫成一行行的訊息（和指標一樣，見 DESIGN.md §5 第 13 點）。第一版每根 K 棒有一半時間花在 `toFixed` 的文字轉換，改成不經過文字之後執行的部分從 143 降到 57 毫秒（同一次量的，當時電腦正忙）。

## M6（函式庫與其餘不支援的寫法）的驗證結果（2026-12-25）

最終輪全部用同一個執行檔（sha256 前 16 碼 `559e40866bed09be`，最後的原始碼重新建置一次，只差連結器寫入的時間戳記四處與除錯識別碼，共 24 個位元組，其餘逐位元組相同）。參考是 96085b01 的伺服器版。每支腳本 Rust 都跑兩次（預設與 `--keep-calls`）。

| 項目 | 結果 |
| --- | --- |
| 主產生器（`fuzz-m3.mjs --generator gen-m6.mjs --seed 63001`，2,000 支，圖 `1D:30`／`60:40`） | 4,000 次：相同 2,984、相同錯誤 816、不支援 200、**不同 0**；開關不同 0 |
| 新種子 `--seed 64501`（500 支，圖 `1D:50`／`60:60`） | 1,000 次：相同 746、相同錯誤 210、不支援 44、**不同 0**；開關不同 0 |
| 新種子 `--seed 64502`（300 支，圖 `15:60`／`1W:12`／`1M:4`） | 900 次：相同 648、相同錯誤 210、不支援 42、**不同 0**；開關不同 0 |
| 新種子 `--seed 63004`（300 支，`--orders` 的行情，每支兩張圖） | 600 次：相同 450、相同錯誤 118、不支援 32、**不同 0**；開關不同 0 |
| 請求檢查 `gen-rules.mjs --seed 64201`（2,000 支，圖 `1D:15`）、`--seed 64202`（1,000 支，圖 `60:20`） | 3,000 次：相同 1,109、相同錯誤 1,717、不支援 174、**不同 0**；開關不同 0 |
| 矩陣 `places`（匯出的每一種東西 × 每一種位置 × 一層與兩層，2,637 支，圖 `1D:15`／`60:20`） | 5,274 次：相同 5,102、相同錯誤 72、不支援 100、**不同 0**；開關不同 0 |
| 矩陣 `values`（內建值、函式、型別、物件、列舉本身 × 每一種位置，1,128 支，圖 `1D:15`／`60:20`） | 2,256 次：相同 1,794、相同錯誤 164、不支援 298、**不同 0**；開關不同 0 |
| 矩陣 `names`（同名，637 支，圖 `1D:15`／`60:20`） | 1,274 次：相同 952、相同錯誤 230、不支援 92、**不同 0**；開關不同 0 |
| 矩陣 `limits`（不可匯出、不可引用、函式庫自己執行，584 支，圖 `1D:15`／`60:20`） | 1,168 次：相同 290、相同錯誤 472、不支援 406、**不同 0**；開關不同 0 |
| 矩陣 `study`（`indicator(timeframe=)`：週期 × 留空 × 輸出，1,332 支，圖 `1D:15`／`60:20`） | 2,664 次：相同 1,850、相同錯誤 798、不支援 16、**不同 0**；開關不同 0 |
| 矩陣 `footprint`（引數 × 讀法 × 位置，1,152 支，圖 `1D:15`／`60:20`） | 2,304 次：相同 2,016、相同錯誤 288、不支援 0、**不同 0**；開關不同 0 |
| 矩陣 `while`（迴圈條件的請求 × 迴圈是敘述、值或在值裡，2,448 支，圖 `1D:15`／`60:20`） | 4,896 次：相同 4,258、相同錯誤 314、不支援 324、**不同 0**；開關不同 0 |
| 矩陣 `ahead`（只在請求週期失敗的敘述 × 請求的位置 × 運算元，1,692 支，圖 `1D:15`／`60:20`） | 3,384 次：相同 1,538、相同錯誤 1,846、不支援 0、**不同 0**；開關不同 0 |
| 矩陣 `receivers`（方法的型別 × 呼叫它的東西，216 支，圖 `1D:15`／`60:20`） | 432 次：相同 220、相同錯誤 0、不支援 212、**不同 0**；開關不同 0 |
| 矩陣 `returns`（留在原處的引數裡的歷史，715 支，圖 `1D:15`／`60:20`） | 1,430 次：相同 1,302、相同錯誤 44、不支援 84、**不同 0**；開關不同 0 |
| `gen-m5` 回歸（種子 63051，1,000 支，`--orders`） | 2,000 次：相同 1,753、相同錯誤 179、不支援 68、**不同 0**；開關不同 0 |
| 矩陣回歸 `grid-m5` 十組（15,057 支，`--orders --turn`） | 30,114 次：相同 29,611、相同錯誤 135、不支援 368、**不同 0**；開關不同 0 |
| M3 各產生器回歸（`gen-m3a`、`b`、`c`、`c-dense`、`d`，種子 63111～63115，各 300 支，各兩種圖） | 3,000 次：相同 2,241、相同錯誤 670、不支援 89、**不同 0**；開關不同 0 |
| `gen-m4a`（種子 63121）、`gen-m4b`（種子 63122）回歸，各 500 支，圖 `1D:30`／`60:40` | 2,000 次：相同 1,506、相同錯誤 374、不支援 120、**不同 0**；開關不同 0 |
| 矩陣回歸 `grid-m3`（3,275 支，圖 `1D:10`）、`grid-m3d`（4,883 支，圖 `1D:30`／`60:40`） | 13,041 次：相同 12,891、相同錯誤 53、不支援 97、**不同 0**；開關不同 0 |
| 矩陣回歸 `grid-m4a`（7,381 支，圖 `1D:12`） | 7,381 次：相同 6,519、相同錯誤 418、不支援 444、**不同 0**；開關不同 0 |
| 矩陣回歸 `grid-m4b`（11,044 支，圖 `1D:30`） | 11,044 次：相同 7,824、相同錯誤 3,091、不支援 128、**不同 1**（兩期前就有的那一支，只差讀取，T214）；開關不同 0 |
| M2 各階段回歸（`gen-phase1`、`23`、`4`、`5`、`6`、`7`、`8`，種子 63101～63107，各 200 支；edge／synthetic，連 L2） | 2,800 次：相同 2,109、相同錯誤 471、不支援 145、無法比較 75、**不同 0**；L2 不同 0 |
| L3：九個產生器（種子 63131～63139）與 `gen-rules`（64203），各 300 支 | 597、870、786、1,303、835、362、517、149、232、111 個切片，相同 5,762、**不同 0**；26 支請求數對不起來，沒有比（多半是沒有人呼叫的函式裡的請求） |
| L3：`grid-m6` 的 `places`、`while`、`ahead` | 439、1,052、1,240 個切片，**不同 0**；留在 `while` 條件裡的 1,350 個請求在 JavaScript 的程式裡沒有名字可配對，只比值 |
| testdata 裡有任何請求的 v6 腳本 455 支（`corpus-m3.mjs`，圖 `1D:30`／`60:50`） | 支援 **453 支（上一期 430 支）**：相同 390、相同錯誤 63、**不同 0**；另外 2 支是跳動週期與分鐘圖的 `session.islastbar`（T145） |
| testdata 整個語料（`corpus-phase1.mjs --runtime server`） | 1,237 支 v6 腳本中支援 **1,236 支（上一期 1,182 支）**：相同 1,234、**不同 0**、無法比較 2（和以前同兩支）；不支援的 1 支用跳動週期 `"1T"` |
| 型別破壞（`type-fuzz.mjs --generator`，`gen-m6` 種子 64601、`gen-rules` 種子 64602，各 1,000 支） | 不同 0 |
| 固定案例（`m6` 659 支，與以前的全部） | 與 JavaScript 引擎完全相同（`cargo test` 重播） |
| `cargo test --workspace --release`、`clippy --all-targets -D warnings`、`fmt --check` | 273 個測試通過、0 失敗、1 略過（需要外部向量檔）；其餘通過 |

產生器的 `--stats`（種子 63001，2,000 支）：26 種匯出的東西當主角各 38 次以上，26 種位置各 36 次以上，搬進函式庫的舊腳本 499 支（六個舊產生器各八十多支，一層與兩層都有），換週期 336 支，迴圈條件的請求 343 支，足跡 325 支。「相同錯誤」多半是網站的規則：匯出函式的參數不能用在請求的運算元、換週期時不能畫圖、足跡只能要一種。

**每種檢查各找到什麼**（★ 是上線中的引擎 `bf257e20` 也有的錯，用它的原始碼 `7c99c5f1` 建置的執行檔重現過）：

- 語料：★ 函式最後的 `switch` 裡的請求（T237）、★ 區塊裡 `barstate.*[k]` 的歷史（T238）、★ 以欄位指派結尾的分支（T240）。
- 主產生器：★ 函式結果是「方法的值的欄位」（T233）、★ `T.new(close[1])` 當引數（T239）、迴圈條件的請求要跑前面全部的敘述（T234）。
- 讀網站的程式：函式庫函式裡的請求另外標記（T235）。隨機腳本沒有碰到，因為要超過 40 個請求或指定 `calc_bars_count`。
- 矩陣：★ 函式裡 `x = barstate.isnew[1]` 是目前這根的值（T242）、★ 沒有呼叫的函式裡的 `plot()` 占編號（T243）、★ 名稱與內建命名空間相同的列舉（T244）、T245、★ `(1).m()`（T246）、`f(x = hour)` 沒有載入日曆（本期新功能，沒有上線）。
- 型別破壞（`type-fuzz.mjs --generator …`，各輪合計約 9 萬 6 千支）：★ 方法的型別與宣告的型別不同（T247）、★ 位移本身是迴圈變數的歷史（T248）、★ 函式結果裡方法引數的歷史（T249）、T250～T256、★ `ta.valuewhen()` 來源的型別不明時被報成型別錯誤（T257）、`strategy.exit()` 在函式裡的編號、函式庫的值接著呼叫方法時的錯誤位置（T231）。最後一輪仍有一支不同：一支腳本同時有兩個錯誤，兩個引擎先報的那個不一樣（`gen-phase5` 種子 63851 第 1857 支），留著。
- 第二輪最終比對：★ `ta.median()` 的視窗同時有 0 與 -0（T258，`gen-phase6` 種子 63105 第 132、172 支），執行時才退回。那次的執行檔（`99ee263d`）作廢。
- 協調者的審查（手寫 132 支、矩陣 575 支）：值不同 0，但全市場比對發現 185 KB 的規則腳本編譯要 86.8 秒（原本 0.68 秒）：有畫圖的腳本都改走完整的請求檢查，而移植時漏了 `pine-request-rules.ts` 的兩個省時作法。補上之後另寫 `gen-rules.mjs` 專門比對這一段，又找到 ★ 兩個錯誤裡先報哪一個函式的（T259，只影響錯誤訊息）。那次的執行檔（`199ad0f8`）也作廢。
- 切片比對（第三輪最終比對，值比對全部不同 0）：`v = while … request …` 的請求在 JavaScript 裡提到迴圈前面、切片照常清理（本期新功能，沒有上線）；★ 元組宣告的值是區塊時（`[a, b] = for …`）封閉的運算元不抽出，所以前面「只在請求的週期出錯」的敘述會讓腳本停止，Rust 給了值（T260）。補了矩陣 `ahead`（`old.exe` 有 81 支不同）並擴大 `while`。那次的執行檔（`da58da65`）也作廢。

**工具的改動**（都是認得新東西或比得更多，沒有放寬）：

- `engine-oracle.cjs`：腳本與函式庫寫在一份文字裡，執行與準備時只送腳本，`library` 的讀取自動回答；讀取一樣列入比對。
- `market.cjs`：回答 `footprints`（由 K 棒的時間決定的假分布，含沒有資料的 K 棒、同一列兩筆、範圍外的價位、沒有價格、亂序）。
- `pin-m3.mjs`、`m3a.rs`：`m6*` 的案例另外釘選函式庫；足跡的讀取以每列跳數分開。
- `slices-m3.mjs`：回答 Rust 編譯時的 `library` 讀取；函式庫裡的請求依連結的次序和 JavaScript 的配對（行號是它自己那份文字的）；認得 `await request.footprint(…)`、不經 `$.call` 的原生呼叫（`g(x).a.b`）與區塊裡的 `let [p, o] = $.toTuple(await $.call(…))`；`while` 條件裡的請求在 JavaScript 的程式裡沒有名字可配對，另外計數（`tested`），同一支腳本的其他請求照樣比對。
- `type-fuzz.mjs`：`--generator`；兩邊不同時換一對新的引擎再跑一次，以那次為準（被破壞的腳本可能改寫 JavaScript 工作程式裡共用的表，像 `xloc.bar_time := …`，影響後面的腳本；網站每次執行都是新的工作程式），次數記在 `again`。
- 測試裡拿函式庫、`request.footprint()`、迴圈條件的請求當「不支援」例子的，換成仍不支援的。

用過的種子：61001～61003、62101～62117（開發中的回歸）、63001～63004、63051、63101～63107、63111～63115、63121、63122、63131～63139、63201～63203、63301～63307、63401、63501～63504、63551～63554、63601～63604、63651～63654、63701～63704、63801～63803、63851～63854、63901、63902、63951、63952、64001、64101～64103、64201～64203、64301、64302、64401～64410、64501、64502、777002。下一期請用新的。

### 速度

執行（`bench-m3.mjs --nested` 的腳本，60 天與 240 天，改動前後的執行檔輪流）：

| 圖表日 K | 先跑的 | 次數 | 改動前（中位數／最小，毫秒） | 這一期 |
| --- | --- | --- | --- | --- |
| 60 | 改動前 | 60 | 159／145 | 156／145 |
| 60 | 這一期 | 60 | 157／142 | 153／138 |
| 240 | 改動前 | 30 | 461／429 | 459／426 |
| 240 | 這一期 | 30 | 500／454 | 495／444 |

沒有變慢。機器上同時有別的比對在跑時各 15 次的那一輪，中位數差 -2%、+8%、+4%、-1%，那是雜訊。

編譯（`bench-compile.mjs --rust-host 改動前,改動後`，約 200 KB 的腳本，單位毫秒）。以後每次改前端的檢查都要量，不可以比前一版慢超過一成：

| 腳本 | 改動前（中位數／最小） | 這一期 | 倍數 |
| --- | --- | --- | --- |
| `plain`（沒有畫圖） | 2,436／2,182 | 2,607／2,178 | 1.07 |
| `drawings` | 2,400／2,137 | 2,315／2,111 | 0.96 |
| `loops`（請求在迴圈裡） | 7,543／7,427 | 2,576／2,288 | 0.34 |
| `library` | 不支援 | 2,604／2,550 | |

語料裡兩個執行檔都能跑的 693 支，編譯合計 2,529 → 2,571 毫秒，反過來的順序 2,420 → 2,431；沒有一支變慢。

## M7（報錯與值照 TradingView）的驗證結果（2026-12-26）

最終輪全部用同一個執行檔（sha256 前 12 碼 `8794b4b6c8c8`）。參考是網站定版的 JavaScript 引擎 `08682c7d` 的伺服器版。每支腳本 Rust 都跑兩次（預設與 `--keep-calls`）。

| 項目 | 結果 |
| --- | --- |
| 矩陣 `tuples`（兩邊各有幾個值 × 右邊是什麼 × 位置，716 支，圖 `1D:15`／`60:20`） | 1,432 次：相同 374、相同錯誤 884、不支援 174、**不同 0**；開關不同 0 |
| 矩陣 `branches`（分支給的元組大小不同，656 支，圖 `1D:15`／`60:20`） | 1,312 次：相同 768、相同錯誤 342、不支援 202、**不同 0**；開關不同 0 |
| 矩陣 `arguments`（引數的型別、個數、名稱 × 函式、方法、函式庫，1,130 支，圖 `1D:15`／`60:20`） | 2,260 次：相同 586、相同錯誤 1,404、不支援 270、**不同 0**；開關不同 0 |
| 矩陣 `methods`（呼叫方法的東西 × 名稱，1,145 支，圖 `1D:15`／`60:20`） | 2,290 次：相同 12、相同錯誤 2,248、不支援 30、**不同 0**；開關不同 0 |
| 矩陣 `constants`（常值與內建常數的歷史，720 支，圖 `1D:15`／`60:20`） | 1,440 次：相同 372、相同錯誤 1,068、不支援 0、**不同 0**；開關不同 0 |
| 矩陣 `fields`（沒有的欄位、欄位的歷史，980 支，圖 `1D:15`／`60:20`） | 1,960 次：相同 554、相同錯誤 896、不支援 510、**不同 0**；開關不同 0 |
| 矩陣 `shadows`（和內建名稱同名的變數，1,620 支，圖 `1D:15`／`60:20`） | 3,240 次：相同 1,404、相同錯誤 1,824、不支援 12、**不同 0**；開關不同 0 |
| 矩陣 `getters`（函式給內建值本身，1,047 支，圖 `1D:15`／`60:20`） | 2,094 次：相同 1,926、相同錯誤 166、不支援 2、**不同 0**；開關不同 0 |
| 矩陣 `unnamed`（沒有名字的值的欄位的歷史，1,088 支，圖 `1D:15`／`60:20`） | 2,176 次：相同 2,176、相同錯誤 0、不支援 0、**不同 0**；開關不同 0 |
| 矩陣 `past`（`?:`、歷史、na 的歷史，1,583 支，圖 `1D:15`／`60:20`） | 3,166 次：相同 3,166、相同錯誤 0、不支援 0、**不同 0**；開關不同 0 |
| 矩陣 `defaults`（欄位的預設值，522 支，圖 `1D:15`／`60:20`） | 1,044 次：相同 832、相同錯誤 206、不支援 6、**不同 0**；開關不同 0 |
| 矩陣 `loops`（`for … in` 的元素選哪個多載，190 支，圖 `1D:15`／`60:20`） | 380 次：相同 244、相同錯誤 100、不支援 36、**不同 0**；開關不同 0 |
| 矩陣 `enums`（列舉當鍵與值，42 支，圖 `1D:15`／`60:20`） | 84 次：相同 74、相同錯誤 8、不支援 2、**不同 0**；開關不同 0 |
| 矩陣 `blocks`（有值的 `if`／`switch`／迴圈 × 分支給什麼 × 誰拿，2,854 支，圖 `1D:15`／`60:20`） | 5,708 次：相同 5,656、相同錯誤 52、不支援 0、**不同 0**；開關不同 0 |
| 矩陣 `firsts`（`var` 的初始值 × 位置，162 支，圖 `1D:15`／`60:20`） | 324 次：相同 324、相同錯誤 0、不支援 0、**不同 0**；開關不同 0 |
| 矩陣 `ends`（函式最後的式子 × 裡面有歷史或狀態的部分，546 支，圖 `1D:15`／`60:20`） | 1,092 次：相同 1,092、相同錯誤 0、不支援 0、**不同 0**；開關不同 0 |
| 矩陣 `overlaps`（和集合的方法同名的自訂方法 × 它收的型別與引數 × 內建方法 × 位置，1,452 支，圖 `1D:15`／`60:20`） | 2,904 次：相同 1,320、相同錯誤 1,584、不支援 0、**不同 0**；開關不同 0 |
| 請求檢查 `gen-rules.mjs --seed 71201`（2,000 支，圖 `1D:15`）、`--seed 71202`（1,000 支，圖 `60:20`） | 3,000 次：相同 1,279、相同錯誤 1,721、不支援 0、**不同 0**；開關不同 0 |
| `gen-m6`（種子 71301，1,000 支，圖 `1D:30`／`60:40`；71302，300 支，圖 `15:60`／`1W:12`／`1M:4`；71303，300 支，`--orders`） | 3,500 次：相同 2,797、相同錯誤 643、不支援 58、無法比較 2、**不同 0**；開關不同 0 |
| 矩陣回歸 `grid-m6` 十組（12,539 支，圖 `1D:15`） | 12,539 次：相同 9,967、相同錯誤 2,124、不支援 448、**不同 0**；開關不同 0 |
| `gen-m5` 回歸（種子 71051，600 支，`--orders`） | 1,200 次：相同 1,084、相同錯誤 114、不支援 2、**不同 0**；開關不同 0 |
| 矩陣回歸 `grid-m5` 十組（15,057 支，`--orders --turn`） | 30,114 次：相同 29,813、相同錯誤 135、不支援 166、**不同 0**；開關不同 0 |
| M3 各產生器回歸（`gen-m3a`、`b`、`c`、`c-dense`、`d`，種子 71111～71115，各 300 支，各兩種圖） | 3,000 次：相同 2,371、相同錯誤 586、不支援 42、**不同 1**（種子 71115 第 125 支，T272：JavaScript 停在無關敘述的錯誤，Rust 給值）；開關不同 0 |
| `gen-m4a`（種子 71121）、`gen-m4b`（種子 71122）回歸，各 300 支，圖 `1D:30`／`60:40` | 1,200 次：相同 856、相同錯誤 275、不支援 67、**不同 2**（同一支的兩種圖，種子 71122 第 269 支，T274：值相同，只差先讀哪個資料集，M4 就有）；開關不同 0 |
| 矩陣回歸 `grid-m3`（3,273 支，圖 `1D:10`）、`grid-m3d`（4,883 支，圖 `1D:30`） | 8,156 次：相同 8,048、相同錯誤 25、不支援 83、**不同 0**；開關不同 0 |
| 矩陣回歸 `grid-m4a`（7,377 支，圖 `1D:12`） | 7,377 次：相同 6,849、相同錯誤 415、不支援 113、**不同 0**；開關不同 0 |
| 矩陣回歸 `grid-m4b`（11,044 支，圖 `1D:30`） | 11,044 次：相同 7,813、相同錯誤 3,099、不支援 131、**不同 1**（M4 就有的那一支，只差讀取，T214）；開關不同 0 |
| M2 各階段回歸（`gen-phase1`、`23`、`4`、`5`、`6`、`7`、`8`，種子 71101～71107，各 200 支；edge／synthetic，連 L2） | 2,800 次：相同 2,009、相同錯誤 663、不支援 85、無法比較 43、**不同 0**；L2 比了 2,009 次，不同 0 |
| L3：九個產生器（種子 71131～71139）與 `gen-rules`（71203），各 300 支 | 5,902 個切片：相同 5,901、只有內建函式的先後不同 0、**不同 1**（種子 71134 第 240 支：Rust 多一個沒有人用的傳回，M6 的執行檔也一樣）；另外 16 個 JavaScript 跑切片而 Rust 只算運算元；31 支請求數對不起來，沒有比 |
| L3：`grid-m6` 的 `places`、`while`、`ahead` | 1,924 個切片：相同 1,924、只有先後不同 0、**不同 0** |
| testdata 裡有任何請求的 v6 腳本 455 支（`corpus-m3.mjs`，圖 `1D:30`／`60:50`） | 支援 **453 支**：相同 390、相同錯誤 63、**不同 0** |
| testdata 整個語料（`corpus-phase1.mjs --runtime server`） | 1,237 支 v6 腳本中支援 **1,236 支**：相同 1,234、**不同 0**、無法比較 2（和以前同兩支）；不支援的 1 支用跳動週期 `"1T"` |
| 型別破壞（`type-fuzz.mjs --generator`，`gen-m6` 種子 71601、`gen-rules` 種子 71602，各 500 支） | 不同 0 |
| 固定案例（`m7` 569 支，與以前的全部） | 與 JavaScript 引擎完全相同（`cargo test` 重播） |
| TradingView 的標準答案 | 83 組成對的線、29 組最後的值、31 種報錯、150 種編譯錯誤：不符 0 |
| `cargo test --workspace --release`、`clippy --all-targets -D warnings`、`fmt --check` | 274 個測試通過、0 失敗、1 略過（需要外部向量檔）；其餘通過 |

**標準答案是 TradingView 自己的結果**：`pine-tv-taiwan-value-blocks-20261226.json`（成對的線、最後一根的值、報錯的代碼與行列）和 `pine-tv-taiwan-call-errors-20261225.json`。改動前的執行檔（M6 的 `559e4086`）前者（當時 136 項）有 88 項不同，其中 43 項是退回。`empty-text-5` 是第 5 版的腳本，Rust 只收第 6 版，跳過。

**每種檢查各找到什麼**：

- `selfcheck`（同一個值用兩種寫法畫成兩條線）：JavaScript 引擎 41 種有效寫法算錯，兩個引擎一起改成 TradingView 的規則（DESIGN.md §1.10.1）。Rust 以前照抄的怪異值整組拿掉（§4 標「Gone (M7)」）。
- 矩陣 `blocks`、`firsts`、`ends` 與手寫案例：`switch` 分支結尾的迴圈有 `break`、函式結尾的加減與元組裡的 `?:`、運算裡集合方法的引數，JavaScript 引擎都已修正。
- `grid-m6` 的 `while`：`var v = while … request …` 的切片多讀一次別的請求（只在開發中）。
- 固定案例：`c ? f() : na`、巢狀 `?:` 的元組（只在開發中）。
- 語料：自訂方法和集合的內建方法同名、收同一種物件、引數不同（`method push(array<float> a, float x, float y)` 旁邊的 `a.push(x)`）時退回，M6 本來支援（只在開發中；上一個候選執行檔 `c7192be36061` 因此作廢，整輪重跑）。補了矩陣 `overlaps` 與 21 支固定案例；物件陣列的這種寫法 M6 也退回，現在支援。
- **上一版對這一版**：新對新的比對看不出兩邊一起退步，所以另外拿 M6 的執行檔與開發版跑約 8 萬支（產生器、M3～M7 的矩陣、手寫案例），JavaScript 拿 `96085b01` 與開發版跑 2,510 支語料（全部相同）與約 9,300 支其他腳本（含改成第 5 版的），每種不同縮到最小後歸類。找到四種退步，兩個引擎都已修正：布林與文字的 `if … else if` 沒有分支成立時的值、引用函式庫方法時設定頁少了策略的設定、`math.round(x)` 讓整數陣列的 `join` 多出 `.0`、函式裡分支中 `barstate.*[1]` 的次數。

**工具的改動**：

- 新增 `grid-m7.mjs`、`value-blocks.mjs`、`typed-na.mjs`、`pine-host/tests/tradingview.rs`（代碼、行列、線的數量都要相符）。
- 產生器跟著 TradingView 的語法：沒有型別的 `x = na` 補型別（留一成）、`o.f[1]` 改寫成 `(o[1]).f`（留 3%）、常值的歷史留 4%。不改的話多半的腳本只會比到同一個編譯錯誤。
- `diff-run.mjs` 的 L2（每根 K 棒後的變數）：不比引擎自己取名的暫存變數（`__stock_value`、`first`、`switch`、`part`、`state` 加編號），兩邊的編號與留下哪些不同；函式替全域變數記的歷史（`$argument_let.…`、`$argument_var.…`）只在一邊有名字時略過，兩邊都有就要相同。`for … in` 迴圈裡宣告的變數在 JavaScript 屬於外層的區塊（T261），列在那裡而 Rust 沒有列的，也略過（迴圈裡的變數本來就都不列）。其餘腳本自己的變數每一個都要有、每根都要相同。
- `slices-m3.mjs`（L3，逐句比對切片）：引擎自己取名的變數不比編號。下列幾種寫法兩邊的程式不同、做的事相同，另外計數，其餘照樣逐句比：JavaScript 把函式結尾的值先放進自己的變數（不另計）；分支直接傳回或先存再傳回、元組各部分的呼叫先後（`ended`）；因為那個變數而不再單獨計算運算元，改跑切片（`projected`）；`var t = table.new(…)`（`tables`）；`f(x).a.b` 呼叫兩次（`twice`，T262）；`c ? a : switch …` 就地執行（`inPlace`，只比呼叫了什麼）；`for … in` 裡的變數屬於哪個區塊（T261，只比名稱）。
- **少比的寫法**（JavaScript 引擎留著的錯，DESIGN.md §4.17）：`gen-phase5`、`gen-phase6` 的 `(… (o[1]).f …)[k]`；`gen-m5` 交易筆數帶小數的格式；`gen-scopes` 兩個同名變數的 `for … in`；`grid-m5` 的 `values`（同 `gen-m5`）；`grid-m3` 的 `op_color`、`mm_color`；`grid-m4a` 呼叫結果的 `set_xloc` 具名引數；`grid-m6` 的 `values-red-operand`；`grid-m7` 的 `getters`（交易筆數當 `ta.*` 的引數）與 `past`（呼叫結果欄位的欄位）。
- 固定案例拿掉 31 支同類的（`phase8` 16、`m6` 11、`m3c`、`m4a`、`m4a-review`、`m4b` 各 1），另有 15 支改寫。兩個同名變數的 `for … in` 改由 `tradingview.rs` 檢查。

用過的種子：71051、71101～71107、71111～71115、71121、71122、71131～71139、71201～71203、71301～71303、71601、71602（最終輪）；777003、777009、777010、779555、779556、796xx、797xx～799xx、7781xx、7782xx、7790xx～7796xx（開發中）。下一期請用新的。

### 速度

編譯（`bench-compile.mjs --rust-host 改動前,改動後 --runs 7`，約 200 KB 的腳本，毫秒）：

| 腳本 | 改動前（中位數／最小） | 這一期 | 倍數 |
| --- | --- | --- | --- |
| `plain`（沒有畫圖） | 1,487／1,406 | 1,360／1,331 | 0.91 |
| `drawings` | 1,429／1,381 | 1,391／1,302 | 0.97 |
| `loops`（請求在迴圈裡） | 1,559／1,385 | 1,442／1,400 | 0.93 |
| `library`（一半的函式在函式庫） | 1,565／1,349 | 1,527／1,353 | 0.98 |

語料裡兩個執行檔都能跑的 731 支，編譯合計 1,975 → 2,011 毫秒；沒有一支慢過三成。

執行（`bench-m3.mjs --nested` 的腳本，兩個執行檔輪流，中位數／最小，毫秒）：圖表 60 天 147／138 → 148／139，240 天 467／448 → 465／444。量的時候機器上還有幾個別的比對。

## M8（加速期）的驗證結果（2026-12-26）

這一期只改速度，做法與為什麼安全見 DESIGN.md §2.12。「舊」是提交 `62f2ad37` 的執行檔（sha256 前 12 碼 `b6541db2cacc`），「新」是最後一版（`98d00eee0217`），最終輪全部用這一個。網頁引擎是 `08682c7d` 的伺服器版。

**新舊兩個執行檔直接對照**（線、模型、記錄、錯誤文字）：

| 來源 | 支數 | 不同 |
| --- | --- | --- |
| M3～M6 的矩陣 | 54,173 | 0 |
| M7 的矩陣 17 組 | 16,453 | 0 |
| M8 的矩陣（`grid-m8.mjs`） | 12,486 | 0 |
| 產生器 17 種（種子 73501～73517，各 300 支，`gen-m6`、`gen-rules` 各 500 支） | 5,500 | 0 |
| 固定案例（M3～M8，全部案例檔） | 4,744 | 0 |
| testdata 的 v6 腳本 | 1,237 | 0 |

M8 矩陣有 46 支拿 `ta.obv` 當迴圈的終點，每根 K 棒往下數幾百萬圈，超過 2.5 秒就不比。

**對網頁引擎**：

| 範圍 | 結果 |
| --- | --- |
| 產生器抽樣：M2 各階段（種子 73101～73107，各 200 支，`edge:400`／`synthetic:400:3`，連 L2） | 2,800 次：相同 2,134、相同錯誤 531、不支援 87、無法比較 46、**不同 2**（一支的兩種圖，T276）；L2 比 2,134 次，不同 0 |
| 產生器抽樣：`gen-m3a`～`m3d`、`m4a`、`m4b`、`m5`、`m6`、`rules`（種子 73111～73115、73121、73122、73051、73301、73201，各 200 支，各兩種圖） | 4,000 次：相同 2,967、相同錯誤 967、不支援 64、無法比較 2、**不同 0**；開關不同 0 |
| L3：九個產生器（73131～73139）與 `gen-rules`（73203），各 200 支 | 3,892 個切片：相同 3,889、**不同 3**（舊執行檔的輸出逐字相同）；另外 23 支的請求數對不起來，沒有比 |
| `grid-m8` `same`（9,604 支，圖 `1D:10`） | 相同 8,545、相同錯誤 1,018、無法比較 41（網頁引擎的迴圈時限）、**不同 0**；開關不同 0 |
| `grid-m8` `nested`、`checks`（192、2,690 支，圖 `1D:10`／`60:20`） | 5,764 次：相同 5,264、相同錯誤 478、不支援 18、**不同 4**（兩支的兩種圖，T277）；開關不同 0 |
| 固定案例（`m8` 156 支，與以前的全部） | 完全相同（`cargo test` 重播，`m8` 兩種開關都跑） |
| TradingView 的標準答案 | 83 組成對的線、29 組最後的值、31 種報錯、150 種編譯錯誤：不符 0；自我檢查 92 支不符 0 |

**同一個程序連續多檔**（`reuse.mjs`，種子 73401～73414、固定案例、三分之一的語料）：2,448 支、9,792 次，沿用編譯 4,977 次，和每檔一個新程序逐字不同的 0。連跑 300 檔記憶體沒有增加（同一段程式的前一版）。

`cargo test --workspace --release` 283 個通過、0 失敗、1 略過（需要外部向量檔）；`clippy --all-targets -D warnings`、`fmt --check` 通過。

**每種檢查各找到什麼**：對照基準沒有找到這一期造成的不同。`phase23` 與 `checks` 找到兩種以前就有、只在網頁引擎錯的寫法（T276 的簡單寫法、T277）。用 `ta.obv` 當迴圈終點的腳本讓對照工具空等，工具改成逾時就重啟引擎。

**工具的改動**：新增 `grid-m8.mjs`、`reuse.mjs`。`bench-compile.mjs` 與 `bench-m3.mjs` 每次在原始碼後面加一行不同的註解：主機會沿用上一次的編譯結果，不加就量到 0。

用過的種子：71xxx（M7）之外，73051、73101～73107、73111～73115、73121、73122、73131～73139、73201、73203、73301、73401～73414、73501～73517（最終輪）；80001～80013、81001～81015、82001～82017、82101～82117、82201～82217、82301～82310、83001～83006、84001～84006（開發中）。下一期請用新的。

### 速度

會員的一支大型腳本（日 K 170 根、約 4.8 萬根一分鐘 K，單一程序，由協調者量，毫秒；各次的機器負載不同，只適合比同一列）：

| 步驟 | 之前 | 之後 |
| --- | --- | --- |
| 引數不配置 `Vec` | 16,400 | 13,790 |
| `RunError` 一個指標、`Value` 兩個字組 | 13,790 | 12,610 |
| 數字的快速路徑、`Store`、`eval` 拆開 | 12,610 | 8,200／6,060 |
| 重複的呼叫合併 | 8,400 | 5,540 |
| 沿用編譯（第二檔起） | 每檔編譯約 340 | 約 0 |

真實行情的整條流程（三檔熱門股、一分鐘 K 6.3 萬根，由協調者量）：單獨一檔約 27 秒（那次機器忙）→ 4.2～4.5 秒；同時 4／8／12／16／20 檔，每分鐘 49／74／91／98／107 檔。

模擬腳本（日 K 170 根，扣掉等資料，輪流 7 次的中位數／最小，毫秒；`big` 各跑 3 次）：

| 腳本 | 舊 | 新 | 倍數 |
| --- | --- | --- | --- |
| `bench-m3 --nested` | 548／538 | 265／257 | 0.48 |
| `--rule 1 --helpers 10` | 1,522／1,485 | 797／782 | 0.52 |
| `--rule mixed --helpers 26` | 362／348 | 215／197 | 0.59 |
| 只為檢查的 `ta.percentrank` | 453／313 | 70／45 | 0.15 |
| `big`（物件、陣列、迴圈、九個請求點） | 40,163／35,338 | 3,914／3,605 | 0.10 |

語料裡能跑的 817 支（日 K 60 根，各 5 次取最小的合計）：編譯 3,316 → 3,367、執行 10,524 → 7,029、模型 399 → 404 毫秒。

編譯變慢的代價：約 200 KB 的腳本（`bench-compile.mjs --runs 9`，中位數，機器上還有別的工作）`plain` 1,789 → 1,946（1.09 倍）、`drawings` 1,053 → 1,179（1.12）、`loops` 1,750 → 2,029（1.16）、`library` 1,987 → 2,119（1.07）。同一個程序跑多檔時只付一次。

行情的傳送：60,000 根一分鐘 K，一根一個物件（正式主機現在的寫法）整次 280 毫秒，欄位格式（`columns.cjs`，引擎已經收）38 毫秒。
