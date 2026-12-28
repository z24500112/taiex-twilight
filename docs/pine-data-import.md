# 進階分析的本機資料匯入

### 上市日 K 的成交股數

進階分析讀取 `/prices/{symbol}?volume_basis=twse_non_block`。上市及上櫃商品的 `volume` 保留原始日量，`non_block_volume` 為一般、零股與盤後定價的合計。僅在鉅額交易資料有涵蓋紀錄且原始日量口徑可確認時填值。最新交易日的鉅額交易約比日線晚四小時公布，公布前先用交易所的總成交股數，`volume_basis` 為 `provisional`；公布後自動改為扣除後的數字，超過一週仍未公布就視為無法確認。欄位無法確認時，`volume_basis` 為 `unverified`，該根 Pine 的 `volume` 為 `na`。興櫃保留來源成交量。週、月 K 先取每日成交股數才加總。[FinMind 資料集定義](https://github.com/FinMind/FinMind-MCP/blob/master/knowledge/datasets.md) · [櫃買中心成交股數定義](https://www.tpex.org.tw/storage/zh-tw/web/stock/trading/intraday_stat/intraday_trading_statD.htm)

台積電 2026-11-20 的本站日量為 88,179,393 股。七筆鉅額成交合計 633,000 股，扣除後為 87,546,393 股，按百萬股取小數兩位為 87.55M。[證交所個股日成交資訊](https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY?date=20261101&response=html&stockNo=2330)

### 盈餘及股利預告

`POST /api/v1/admin/pine-forecasts` 接受一份有來源的完整公告。金額採商品幣別，日期採 Unix 毫秒。盈餘預告的 `fields` 可帶 `time`、`period_end_time`、`revenue`、`eps`，股利預告可帶 `ex_date`、`pay_date`、`amount`。每份有效公告須有預計發表時間或除息日，以便選出下一次事件。其餘欄位省略或填 `null` 時 Pine 取得 `na`。

```json
{"symbol":"TWSE:2330","kind":"earnings","event_id":"example-2025Q1","available_at":1743469200000,"currency":"TWD","source":"測試公告","fields":{"time":1744876800000,"period_end_time":1743436800000,"eps":8.5}}
```

更正時沿用 `event_id`，提供新的 `available_at` 及整份預告。撤銷時帶 `cancelled:true` 並省略 `fields`。讀取預告時，以腳本啟動時刻及分析截止日兩者較早者為準。同次計算的即時更新沿用該時刻，重新套用腳本或變更輸入時才取得新版本。若本站已有可核對的 `TaiwanStockDividend` 公告，就從公告的現金股利、除息日與發放日取值。只有日期的台股公告以台北當日零時表示。管理者可用 `TaiwanStockDividend/資料日期/record_key` 指定要取代或撤銷的本地股利預告。

### 時間序列

已登入的管理者可用 `POST /api/v1/admin/pine-data` 登錄本站取得授權的時間序列。每個序列由 `function`、`symbol`、`field`、`period` 共同識別。所有登入會員都能在圖表中讀取已登錄的序列。

| function | symbol | field | period | unit 範例 |
| --- | --- | --- | --- | --- |
| currency_rate | USD | TWD | 省略 | TWD/USD |
| economic | TW | GDP | 省略 | 依來源註明幣別、倍率或百分比 |
| splits | TWSE:2330 | numerator 或 denominator | 省略 | ratio |
| dividends | TWSE:2330 | gross 或 net | 省略 | TWD/share |
| earnings | TWSE:2330 | actual、estimate 或 standardized | 省略 | TWD/share |
| financial | TWSE:2330 | 官方 financial ID，如 TOTAL_REVENUE | FQ、FH、FY 或 TTM | TWD |
| financial | TWSE:0050 | AUM、FUND_FLOWS、NAV 或 NAV_ALL | D | 依定義填寫幣別或每單位金額 |
| quandl | BCHAIN/HRATE | 由 0 開始的欄序，如 0 | 省略 | 依該欄定義 |
| seed | seed_my_repo | TEST_FEED 等大寫資料代號 | 省略 | OHLCV |

將 `Content-Type` 設為 `application/json`，沿用本站登入 cookie，並將 `GET /api/v1/auth/me` 回傳的 `csrf` 放入 `X-CSRF-Token`。下列格式示範登錄一個空序列。匯入時將 `source` 換成實際提供者與資料定義。

```json
{
  "function": "currency_rate",
  "symbol": "USD",
  "field": "TWD",
  "source": "資料提供者及匯率定義",
  "unit": "TWD/USD",
  "revision": 1,
  "items": []
}
```

每筆觀測提供 `time`、`available_at`、`value`。兩個時間均為 Unix 毫秒。`available_at` 一律填寫這一版本的數值實際可取得的時間。

股利、拆股與盈餘若以日 K 等來源時段提供，可以填寫 `close_time`。此時 `time` 是來源棒的開盤時間，`close_time` 是收棒時間，兩者都使用交易所實際時段。歷史日內圖可以依 `lookahead` 把資料對齊開盤或收棒。若來源只記錄一個公告時刻，省略 `close_time`，資料便按單一事件時刻合併。分析截止日早於實際發布日的觀測會被排除，來源棒收盤後才公布的修訂則在修訂可得時刻出現。

台積電的內建 `earnings.standardized` 使用已核對合併財報中的稀釋股數及盈餘，目前涵蓋 2026 年第一季至第三季。API 的 `time` 與 `availableAt` 取自完整財報申報受理時間。`historicalOpenTime` 與 `historicalIntradayTime` 則提供已驗證的歷史對齊時間。截止日早於受理日期時，該筆觀測尚不可查。[台積電財報附註與受理證據](../internal/httpapi/pine_tsmc_diluted_eps.json)

### 公司事件逐棒對照

在 TradingView 的目標股票與週期執行 [公司事件對照腳本](../testdata/pine-tv-corporate-events.pine)，匯出含 `EVENTMETA` 與 `EVENTROW` 的 Pine Logs CSV。腳本紀錄已收棒的 OHLCV、毫秒時間，以及 gross 股利、actual 盈餘、拆股分子三種資料在四種 gaps／lookahead 組合的結果。覆蓋日內、日與週 K 時須各自匯出一份。

本站的輸入 JSON 需包含 `symbol` 及 `series`。在 `series` 的 `dividends.gross`、`earnings.actual`、`splits.numerator` 三個鍵放入同一分析截止日的 `/api/v1/pine-data` 回應，保留 `dataset`、`unit`、`items`。請核對雙方的公司事件、來源幣別與交易時段。實際執行使用 CSV 的行情以及本站的事件數值。

```sh
node web/tests/browser/pine-event-parity.cjs event-log.csv site-event-inputs.json web/dist/pine-preview event-report.json
```

取得可用於此項比對的授權後，也可以將第一個引數換成通用繪圖匯出 JSON。根物件包含 `market`、`timeUnit`、`plots`、`rows`。每筆 `plots` 用 `id` 和 `title` 對應腳本輸出的九個 `chart_*` 欄及十二個公司事件欄。每筆 `rows` 提供 `time`，以及以 plot ID 為鍵、數字或 `null` 為值的 `plots` 物件。`timeUnit` 可為 `s` 或 `ms`，Pine 的 `chart_time` 和 `chart_close_time` 一律用毫秒。

將參考來源的 `symbol`、`timeframe`、`timezone`、`currency`、`session`、`mintick` 放在 `market` 內，本站輸入 JSON 在根物件提供同六欄，以及按時間排序的本站 `bars`。每根含 `time`、`closeTime`、`open`、`high`、`low`、`close`、`volume`。驗收工具會逐欄核對商品身分、歷史時窗及完整 OHLCV，用通過核對的本站 K 棒重播，再檢查 worker 實際讀到的行情。正在形成及尚未成為歷史的 K 棒會排除。格式回歸使用合成數據，執行 `node --test web/tests/pine-event-capture.test.mjs` 可單獨檢查。

報告包含原始碼、行情對照檔、本站輸入與引擎的 SHA-256，各輸出第一個有效值及首個逐棒差異。只要有輸出缺少任何可核對的實際數值，即使所有值皆為 `na`，該份完整驗收也會回報未通過。

匯率值代表一單位基準幣可兌換的報價幣數量。`time` 填來源下一交易段的實際生效時間，`value` 填前一交易段確認的收盤價。K 棒在開棒當下讀取最新已發布且生效的匯率。USD／TWD 與 TWD／USD 各有來源報價及單位，按方向登錄。匯率欄位也接受 `USDT`，例如 `USD/USDT`。格式有效但尚未登錄的匯率維持資料來源缺口。[TradingView 資料請求與貨幣轉換](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#requestcurrency_rate)

`request.security()` 與 `request.security_lower_tf()` 的 `currency` 會依來源商品幣別讀取對應方向的匯率。聚合多個交易日的週期需要來源日 K，以各日換算後的價格建立開高低收。外匯驗證檔只用於比對，實際查詢仍由站內已登錄的來源供應。

拆股使用來源公告的分子及分母。財報使用所選會計期間的原始金額或比例，財報 `time` 指下一會計期間的首根可交易 K 棒。海外公司可使用含交易所前綴的完整代號，例如 `NYSE:BRK.B`，並按來源填寫每股幣別，例如 `USD/share`。[財報欄位與生效時間](https://www.tradingview.com/support/solutions/43000564727-what-financial-data-is-available-in-pine/)

ETF 每日資料使用該筆觀測的生效時間，數值可供查詢的時間取生效、發布兩者較晚者。登錄時按官方資料表與範例檢查財報欄位與期間配對，以及總經資料的地區與欄位代碼。[ETF 每日資料欄位](https://www.tradingview.com/support/solutions/43000564727-what-financial-data-is-available-in-pine/) · [總經欄位與地區](https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/)

本站既有財報的自動對應讀取同一修訂的 `research_publications`，也支援直接核對本站原始記錄的公告索引。營收、毛利、營業利益、稅前淨利、歸屬母公司淨利及營業外收支合計的 TTM 必須有連續四季已公布金額。若公告列明報表涵蓋月數與公司年結月份，可在該公告的 `evidence` 保存 `period_months`（3、6、12）與 `fiscal_year_end_month`（1 到 12）。引擎據此選出半年與年度的期末餘額或完整期間金額。EPS 使用該半年或全年的直接揭露。缺少結算月份時保留空值，另行登錄的指定期間序列仍優先使用。[稅前淨利與 TTM 定義](https://www.tradingview.com/support/solutions/43000563462-what-is-pretax-income/)

`TWSE:2317` 和 `TPEX:6488` 的公告索引以商品、會計期間、科目及台幣元金額核對本站紀錄。季損益可由同一會計年度相鄰兩份累計公告相減，已核對的期末餘額直接取該季。分析日期早於公告時不可取得該筆資料。鴻海已核對的三項單季財報欄位另驗證完整財報附註，採完整報表上傳時間。腳本的歷史落點取會計期最後交易日的紐約時間零時。已登錄的序列維持優先。[公告索引](../internal/httpapi/pine_mops_financial_filings.json) · [附註索引](../internal/httpapi/pine_honhai_financial_notes.json) · [逐棒對照](../reports/pine-taiwan-financial-filings.json)

兩家公司 EPS 附註以本站歸屬母公司淨利核對期間，提供單季、年度加權股數、基本與稀釋 EPS 及單季稀釋淨利。季度、年度與前九個月的金額須符合本站相對應的連續季度。第四季稀釋 EPS 由年報及第三季累計附註計算。第四季基本 EPS 使用已確認的單季股數或比率，TTM 仍要求連續四季。新資料依完整財報上傳日控制最早可取得日期。已登錄來源維持優先。[附註索引](../internal/httpapi/pine_issuer_financial_eps.json) · [逐棒對照](../reports/pine-taiwan-issuer-eps.json)

鴻海與環球晶的 `TOTAL_SHARES_OUTSTANDING/FQ` 以本站資產負債表的普通股股本、庫藏股與公司股本附註核對。財報有直接揭露的期末股數時，採已確認的申報精度，再扣除庫藏股。鴻海第四季基本股數及基本 EPS 使用經核對的期末流通股數。2022 年第四季兩家公司的稀釋淨利與稀釋股數使用全年和前九個月附註。2022 年第一季至 2026 年第三季的附註及同輸入逐棒結果可重播。[股本附註索引](../internal/httpapi/pine_issuer_share_basis.json) · [逐棒對照](../reports/pine-taiwan-share-basis.json) · [TradingView 流通普通股定義](https://www.tradingview.com/support/solutions/43000670331-total-common-shares-outstanding/)

環球晶的毛利、銷貨成本、折舊與攤銷和相關比率使用 2021 Q3 至 2026 Q3 的附註。請求期間所需的本站損益及現金流科目金額必須與申報相符。FQ 的損益折舊與攤銷取單季附註，現金流使用已核對的年初累計差額。2021 Q3 使用附註直接揭露的單季金額並核對本站累計值。FY 使用全年申報，TTM 要求連續四季。半年毛利與銷貨成本在已核對的期間維持缺值。完整財報上傳後才供固定分析日期使用，已登錄來源維持優先。[附註索引](../internal/httpapi/pine_globalwafers_costs.json) · [逐棒對照](../reports/pine-taiwan-gwc-costs.json)

台積電的 `EARNINGS_PER_SHARE_BASIC` 和 `EARNINGS_PER_SHARE_DILUTED` 有 FQ 與 FY 的申報對照。本站自損益表讀取歸屬母公司淨利，金額與同一會計期間申報相符才用該申報的基本或稀釋加權股數換算。兩年第四季的 FQ 基本 EPS 取本站數值，稀釋 EPS 取公司發布數字。FY 核對四筆季度淨利，使用年度加權股數。分析日限制以完整財報受理時間為準。已登錄的序列維持優先，基本 EPS 仍可讀取符合原本財報發布證據的其他期間。[申報索引](../internal/httpapi/pine_tsmc_financial_eps.json) · [逐棒對照](../reports/pine-taiwan-financial-eps.json)

台積電兩個 EPS 欄位的 `TTM` 由截至分析日可取得的連續四季申報值加總，再取至小數第四位。通用的 `EARNINGS_PER_SHARE` 的 `TTM` 依同一稀釋序列供應。各季必須有與申報相符的本站損益，缺一季就沒有該窗口的新值。歷史落點沿用會計期最後交易日。已登錄的自訂來源仍按原優先順序供應。[原生重播與來源差異](../reports/pine-taiwan-ttm.json)

`CASH_F_OPERATING_ACTIVITIES`、`CASH_F_INVESTING_ACTIVITIES`、`CASH_F_FINANCING_ACTIVITIES` 分別讀取本站現金流量表的營業、投資與籌資活動淨額，保留流出的負號與 TWD 元單位。公告證據須包含報表涵蓋的 3、6、9 或 12 個月及公司年結月份。各期間優先取直接揭露。若第三季只披露九個月累計，且同一會計年度的前六個月累計已公開，兩者相減即為第三季淨額。半年可由相鄰兩季相加，或以全年減上半年。年度或 TTM 可由兩個連續半年或四個連續季度加總。若缺少期間中間的紀錄，TTM 仍可用上年度全年加本年累計、再減上年同期累計，前提是三份報表都已公開，且使用相同的會計年結。變更年結或缺少前期時，只採用仍有完整期間證據的路徑。[TradingView 現金流欄位](https://www.tradingview.com/support/solutions/43000564727-what-financial-data-is-available-in-pine/)

台積電 2021 Q3 至 2026 Q3 的 63 筆現金流年初累計淨額已與合併財報逐筆核對。本站記錄須符合申報的商品、日期、科目與金額；分析日須已到 SEC 受理日。由於本站的原始現金流紀錄自 2021 Q3 起，2021 Q3 尚無同期上半年累計可扣除，首筆可計算的單季現金流為 2021 Q4。[台積電歷年合併財報](https://investor.tsmc.com/english/financial-reports) · [逐季申報與金額證據](../internal/httpapi/pine_tsmc_filings.json)

`TWSE:2330` 的 2025 年第一至第三季另有台積電重大訊息與合併財報可核對。本站將三個月損益表中的營收、毛利、營業利益、稅前淨利和營業外收支合計從新台幣千元換算為元，逐一核對 FinMind 商品、季度、科目及原始數值後，正常的 `request.financial()` 就能讀取。可得時間取公司在公開資訊觀測站的發言時間，依序為台北時間 2025-05-13 17:40:17、08-12 18:20:44 及 11-11 18:17:55。重大訊息揭露當年度累計至該季的金額，減去前一期累計值即可取得單季數字，營業外收支另由稅前淨利減去營業利益核對。三份向 SEC 申報的財報也直接列有這些單季數字。若本站另有更早可核對的同修訂公告，較早截止日仍可查得。[公開資訊觀測站歷史重大訊息](https://mops.twse.com.tw/mops/#/web/t05st01) · [第一季原始報表](https://www.sec.gov/Archives/edgar/data/1046179/000104617925000059/tsmc2025q1consolidatdfinan.htm) · [第二季原始報表](https://www.sec.gov/Archives/edgar/data/1046179/000104617925000097/tsmc2025q2consolidatedfina.htm) · [第三季原始報表](https://www.sec.gov/Archives/edgar/data/1046179/000104617925000128/a2025q3consolidatedreport-.htm)

從 2025 Q1 至 2026 Q3，台積電向 SEC 申報的合併財報也核對了 `ADDITIONAL_PAID_IN_CAPITAL`、`PPE_TOTAL_NET`、`RETAINED_EARNINGS`、`COST_OF_GOODS` 與 `TOTAL_OPER_EXPENSE` 的本站來源。總營業費用需同一會計期間的 `CostOfGoodsSold` 和 `OperatingExpenses` 都有發布證據才加總。固定分析日用 SEC 受理時間檢查資料是否可得。2025 Q4 的兩筆費用採全年減前三季累計。[TradingView 總營業費用定義](https://www.tradingview.com/support/solutions/43000553615-what-are-total-operating-expenses/)

執行 `python scripts/audit-pine-tsmc-filings.py` 會驗算累計金額的差額，並對本機 Compose 的 PostgreSQL 開啟唯讀交易，列出合併財報金額與符合的 FinMind 紀錄數。加上 `--mops` 會用 PowerShell 向公開資訊觀測站查回 2025 年前三季的公告，核對發言時間、會計期間、金額與單位。[逐季證據、MOPS 公告序號與 SEC 申報索引](../internal/httpapi/pine_tsmc_filings.json)

後續每批遞增 `revision`，每一批最多包含每個有效時間的一筆數值。修訂可沿用原有效時間並提供新的可得時間。每個批次以交易寫入，重送相同的最新一批會回傳成功；同版本內容相異或跳號會回傳 HTTP 409。已登錄序列的來源與單位固定，讀取時優先於本站預設映射。

`GET /api/v1/pine-data/USD?function=currency_rate&field=TWD&end=2020-02-10` 可核對結果。查詢受台北分析截止日以及當前時間限制。事件以有效、可得兩個時間較晚者為準。經濟數值須在截止前已公開，歷史對齊使用 `time`，即時對齊使用 `time` 與 `available_at` 中較晚的時間。較早期的觀測修訂不會取代其後已出現的觀測。財報在確認截至分析日已公開後，按官方歷史顯示方式回填至次期首根 K 棒。

已登錄的 `TW/INTR`、`TW/CPI`、`TW/IRYY`、`TW/UR`、`US/INTR`、`US/CPI`、`US/NFP` 供應對應的 `request.economic()` 與 `ECONOMICS` 日線。月資料採期末日 UTC 零時作為歷史觀測位置，發布時間保留在 `availableAt`。固定分析日依公布順序選用當時可得的版本。台灣資料採用主計總處未季調總指數、由同一份月報指數計算的年增率，以及戶籍人口季調失業率。基期改編及後續修訂也有各自的公布時間。[主計總處 CPI 與年增率](https://www.stat.gov.tw/cp.aspx?n=2665&s=2726) · [主計總處人力資源調查](https://www.stat.gov.tw/News.aspx?n=4000&sms=11040)

合法且已登錄的空序列回傳 HTTP 200 與空的 `items`，圖表可顯示 `na`。欠缺資料來源或未支援的欄位回傳 HTTP 422。格式無效的商品或幣別回傳 HTTP 404。

台積電 2025 年第一至第三季的所得稅應付款、非控制權益、負債及權益總額另有 SEC 合併資產負債表金額可核對。對應 ID 為 `INCOME_TAX_PAYABLE`、`MINORITY_INTEREST`、`TOTAL_LIABILITIES_SHRHLDRS_EQUITY`。本站按各季 EDGAR 受理時間檢查可取得日，僅採用精確符合公司、季末、科目及金額的版本。FH 取半年期末餘額。原始單位為新臺幣千元，本站回傳新臺幣元。[第一季](https://www.sec.gov/Archives/edgar/data/1046179/000104617925000059/tsmc2025q1consolidatdfinan.htm) · [第二季](https://www.sec.gov/Archives/edgar/data/1046179/000104617925000097/tsmc2025q2consolidatedfina.htm) · [第三季](https://www.sec.gov/Archives/edgar/data/1046179/000104617925000128/a2025q3consolidatedreport-.htm)

### Pine Seeds 與 Quandl

Pine Seeds 每筆使用 `time`、`available_at` 和 `open`、`high`、`low`、`close`、`volume`。同一批一日一筆，`time` 用資料日 UTC 00:00，`available_at` 用該版本實際發布時間。單值指標可將 OHLC 四欄填同值並將成交量填 0。讀取 `GET /api/v1/pine-data/seed_my_repo?function=seed&field=TEST_FEED&end=2020-02-10` 會回傳截至分析日已發布的 OHLCV，供腳本在該資料集計算 expression。[Pine Seeds 格式](https://github.com/tradingview-pine-seeds/docs/blob/main/data.md)

Quandl 的商品鍵保留供應商與資料集名稱，路徑中的斜線需 URL 編碼，例如 `GET /api/v1/pine-data/BCHAIN%2FHRATE?function=quandl&field=0&end=2020-02-10`。Pine Seeds 商品與 Quandl 欄位由本站管理者匯入；未登錄的精確鍵回傳 HTTP 404，已登錄但尚無可用觀測回傳 HTTP 200 與空序列。[Quandl 語法](https://www.tradingview.com/pine-script-docs/v5/concepts/other-timeframes-and-data/)
### 還原價與拆股比例

`tickerid()`（v3 與 v4）、`ticker.new()` 及 `ticker.modify()` 可指定 `adjustment.none`、`adjustment.splits` 或 `adjustment.dividends`。預設行情套用截至分析日已確認的分割、配股、現金增資與減資比例。指定 `adjustment.none` 可讀取原始行情。核對單一商品的調整因子可呼叫 `GET /api/v1/pine-adjustments/TWSE:0050?mode=splits&from=2025-06-10&end=2025-06-18`。每筆事件提供生效交易日、歷史價格乘數及歷史成交量乘數。交易所 0050 公告的換股比例為 4:1，6 月 18 日以前的 OHLC 乘以 0.25、成交量乘以 4。因子先套用在原始 K 棒，再計算週、月與 Heikin-Ashi。[臺灣證券交易所原公告](https://www.twse.com.tw/rwd/zh/announcement/announcement_detail?id=E7448C2030A711F0AC832D9568472C08&response=json)

來源依商品登錄的拆股分子、分母及每股現金股利，並使用固定分析日當時已公開的修訂。未登錄拆股時，本站原始資料包含兩市場已保存的換發及 ETF 分割公告。精確股數與生效日記錄在 `internal/httpapi/pine_split_notices.json`，每筆附官方公告網址。沒有登錄公告的分割與面額變更，由交易所公布的前後價格推算比例：分割後價格等於分割前價格除以比例（誤差一分以內），而且只有一個簡單比例符合時才採用（`pineSplitRatio`；2021 年 10 月至 2026 年 12 月的 35 次都符合）。原始涵蓋區間不足、參考價推算不出唯一比例、股利版本缺少可得時間、同日現金和權利條件無法拆分時，行情端點會回報 HTTP 422 與缺少的證據。

指定還原時，每一天都要有來源的答覆（`actionCoverage`）。來源回覆「沒有資料」的日子，要和行情一致才算沒有事件：個股除權息看開盤價有沒有超出漲跌幅，分割與面額變更（至少一變二）和 ETF（可能沒有漲跌幅限制）看有沒有超出三成五；超出的那天就必須有企業行動紀錄。事件落在颱風假等休市日時，算在下一個交易日。興櫃轉上市櫃的第一天沒有漲跌幅限制，不列入。ETF 的除息另外和股利公告逐日核對。當天的企業行動要晚上才會匯入，最後一次答覆之後一週內的日子，只要沒有已公告的除權息就先視為沒有事件；有公告的那一檔會說明還沒有參考價。

配股與現金增資的係數來自股利公告（`TaiwanStockDividend`），一般圖表、`adjustment.splits` 與 `adjustment.dividends` 共用（`internal/httpapi/pine_stock_dividend_factors.go`）；`adjustment.dividends` 另外乘上（1 − 當天現金股利 ÷ 前收盤）。規則依 2026-12-28 和 TradingView 逐筆對照的結果：

- 現金增資在 90 天內用同一個認股率（相差 1% 以內）重新公告除權日，代表改價重辦，只算最後一次。重新公告之前，第一次仍然算數。
- 認購價不低於前收盤價時，認購權沒有價值，不還原。
- 公告沒有認購價時，由交易所的除權參考價反推：原股東認購七成五或八成，只有一種算法得到整角的價格才採用；用 565 筆已知價格驗證，推得出來的 528 筆全部正確。
- 指定還原時，公告條件算出的除權息值要和交易所公布的相同（`exchangeAgrees`），否則回報「除權事件缺少可核對的股份與認購條件」與日期。

配股與現金增資同一天時，本站把兩個係數相乘。TradingView 有 7 次相同，另外 6 次把配股重複計入認購係數，本站不照做。

上市 ETF 的分割日期以證交所自 2021 年 6 月 30 日開放分割後至 2026 年 11 月 24 日的 TWTCAU 名單核對。顯式分割調整使用該名單確認事件，比例取個別公告的原新單位數。查詢已確認無任何分割事件的上市 ETF 時，資料端點回傳空序列。00662 的歷史跨股請求在 2026 年 11 月 11 日停牌首日出現 1 拆 5，價格調整從 11 月 17 日換發生效日起套用。[證交所 ETF 分割資料](https://www.twse.com.tw/zh/announcement/split/twtcau.html) · [證交所 2021 年報](https://www.twse.com.tw/downloads/en/about/company/annual/2021/ebook/files/basic-html/page28.html) · [富邦 00662 公告](https://www.twse.com.tw/zh/ETFortune/announcement?company=A00010&date=20260910&fund=00662&seq=1&type=other)

個股停牌時，週、月 K 仍以證交所日曆決定 `time` 與 `time_close`。價格和成交量依商品實際的日 K 彙總，資料截止日也套用於聚合前的個別行情。[停牌與復牌逐棒報告](../reports/pine-taiwan-halts.json)

0050 與台積電的部分早期稅前股利可由交易所及發行人公告提供。這些公告只在本站未匯入同日事件時補入 `dividends.gross`。稅後股利可用獨立來源登錄為 `dividends.net`。歷史週 K 及月 K 的 `lookahead_off` 在事件所在週期之後的第一根圖表 K 棒讀取新值。[股利來源清冊](../internal/httpapi/pine_twse_dividend_notices.json) · [股利及拆股逐棒報告](../reports/pine-taiwan-corporate-calendar.json)

現金股利價格乘數為 `1 - 每股現金股利 ÷ 除息前收盤價`。依原生台股樣本，本站先將每次除息的乘數取至小數第八位，再累乘各事件。[股利公式逐棒對照](../reports/pine-taiwan-ticker-context.json)

### 非標準圖表的行情來源

四種價格圖共用請求指定的商品、週期、交易時段、還原價與分析截止日。載入較短視窗時，計算仍從該商品已取得的歷史價格開始。Line Break 按收盤價與最近 N 根已形成線條的高低比較。固定磚距 Renko 接受收盤價來源及選配影線。同時形成的每塊磚各自保有一根歷史索引，若同一來源 K 棒無法分出各磚的成交量，各磚的成交量會缺值。[TradingView 的 Line Break 計算](https://www.tradingview.com/support/solutions/43000502273-introduction-to-line-break-charts/) · [Renko 價格與反轉範例](https://www.tradingview.com/support/solutions/43000502284-understanding-renko-charts/) · [Renko 影線](https://www.tradingview.com/support/solutions/43000481040-what-do-renko-wicks-mean/)

固定反轉幅度 Kagi 與固定格距點數圖在原欄延伸價位，反轉時開新欄。點數圖接受 `close` 或 `hl`。本站用觸發反轉的來源 K 棒收盤時間記錄上一欄的確認時間，因此歷史 `lookahead_off` 查詢會等到反轉才看到完整欄高低。各圖的初始化、來源歷史深度、時間戳、成交量及即時投影仍需以同資料的 TradingView 商品輸出逐棒核對。ATR 與百分比格距、Renko 的 OHLC 來源及舊版 Kagi／Line Break 的非收盤價來源會回報對應的相容性缺口。[TradingView Kagi 計算](https://www.tradingview.com/support/solutions/43000502272-learn-to-use-kagi-charts/) · [TradingView 點數圖計算](https://www.tradingview.com/support/solutions/43000502276/) · [點數圖 High-Low 計算次序](https://chartschool.stockcharts.com/table-of-contents/chart-analysis/point-and-figure-charts/point-and-figure-basics/point-and-figure-scaling-and-timeframes)
