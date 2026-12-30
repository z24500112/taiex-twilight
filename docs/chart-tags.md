# K線標籤

使用者 2026-12-30 要求：在個股資訊的 K 線上，直接標出 Pine 腳本寫的特定文字，樣子像「高／低」價標示。

## 會員看到的

- 個股頁的日 K 與分鐘 K（分時線不標）上方有「K線標籤」按鈕，旁邊每組標籤一個小按鈕：顏色、名稱、這張圖上有幾根 K 棒，按一下隱藏或顯示。
- 最多 5 組。每組是一份腳本（腳本庫的或貼上的）、要找的文字、顏色、用在哪些週期。只有自己看得到，每檔股票都套用。
- 圖上只寫符合的那一行；整個標籤的文字在提示框，以及固定日期後的圖下方。
- 還沒收完、或收盤後正式資料還沒進來的 K 棒用虛線框，提示框寫「尚未定案」：條件之後可能不成立，標籤會消失，和 TradingView 一樣。
- 「標籤清單」（使用者 2026-12-31）：用燈箱列出這張圖的所有標籤，新的在前；可以只看一組、搜尋文字。點一筆就關閉燈箱，把圖移到那一根並固定；再打開會停在剛才那一筆，選的組別與搜尋文字也保留。
- 連續好幾天寫同樣的字時，只有貼著 K 棒、不擋到別根的才寫字，其餘是小點。
- 沒有空間寫字的標籤改成同色小點，放大就會寫出來；近的優先。

## 來源：快速選股（使用者 2026-12-31）

- 選一個自己的選股範本，這檔股票每個被選中的日子，在日 K 的 K 棒下方標「進場」。使用者的決定：每個選中的日子都標、標在被選中的那一天、只標日 K。
- 結果和快速選股頁相同，範圍也算（市場、股本級距、自選股、指定股票、ETF）。`GET /api/v1/screeners/{id}/days`（`screenerDays`）→ `research.ScreenDays`：範圍用快速選股的同一段查詢（`universeSQL`），逐日判斷用回測選股池的 `poolJudge`。`TestScreenDaysAreThoseOfAScreening` 和正式選股逐日比對。
- 今天要等正式收盤資料進來才會標；頁面開著時每 10 分鐘再問一次，因為法人、主力晚上才到。
- 範本改了，標籤的版本（`updated_at`）跟著變，會重新計算；範本刪了，標籤會提示換一個。
- 含 Pine 腳本或盤中價條件的範本不能用（`DaysOfOneStock`）。
- 不載入 Pine 引擎。先問最近三年，再問更早的；伺服器同時最多算 2 個。

## 計算（Pine 腳本）

- 在會員的瀏覽器裡，用「進階分析」的引擎與資料（`web/src/chart-tag-engine.ts`），所以兩邊的標籤相同。伺服器只存設定。
- 沒有標籤的會員不會載入引擎，也沒有多的請求。
- 同一份腳本不論幾組標籤都只算一次；不同腳本一份接一份算。換股票、換週期、打開「進階分析」時停止；頁面在背景時不算，回來再補。
- `max_labels_count` 一律用 500（TradingView 的上限），因為圖上只顯示其中幾種文字。
- 盤中（今天、跟著最新日期）每約 10 秒跟著行情更新；其他時候算一次，正式收盤資料進來時再算一次。
- 看過的股票留著最近 30 個結果，回來時先顯示，再重新計算。

## 規則

- 只接受第 6 版的指標（`pinenotify.CheckSource`），和 Pine 腳本通知相同。
- 腳本庫的腳本：在腳本庫存檔時，同一個交易把新內容寫進 `chart_tags.source`（`savePineScript`）；腳本庫刪除後留著最後一份。
- 「符合」：標籤的某一行包含任一個片語，和 `internal/pinetext` 相同；兩邊用同一組案例測試（`testdata/pine-text-lines.json`）。
- 標在 K 棒上方或下方：先看 `yloc`，再看 `label_down`／`label_up`，其他用腳本自己那根 K 棒的中間價分。不用頁面上的價格，因為腳本的 K 棒可能還原過。
- 畫在最後一根右邊的標籤（說明現況）算在最後一根。

## 檔案

| 部分 | 檔案 |
|---|---|
| 設定的接口與資料表 | `internal/httpapi/chart_tags.go`、`098_chart_tags.sql` |
| 哪根 K 棒、哪一邊、哪幾行 | `web/src/chart-tags.ts` |
| 計算 | `web/src/chart-tag-engine.ts`（腳本）、`web/src/chart-tag-screens.ts`（快速選股） |
| 排版（日 K 與分鐘 K 共用） | `web/src/chart-tag-layout.ts`、`web/src/echart-tags.ts` |
| 畫面 | `web/src/components/ChartTags.tsx`、`ChartTagDialog.tsx` |

## 檢查

- `web/tests/chart-tags.test.mjs`、`internal/httpapi/chart_tags_test.go`。
- `web/tests/browser/chart-tags.cjs`：對著預覽站（8081）走完整流程，並核對日 K、1 分、5 分的標籤和「進階分析」完全相同。
- `web/tests/browser/layout-audit.cjs --only 個股頁-K線標籤,個股頁-K線標籤-快速選股,個股頁-K線標籤-清單,個股頁-K線標籤-分鐘K,個股頁-K線標籤-設定`。
