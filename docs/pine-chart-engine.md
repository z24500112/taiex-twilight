# 進階分析的 Pine 引擎

個股頁「進階分析」可以用兩個引擎計算 Pine 腳本：原本的引擎（`pine-runtime.js`）和 Rust 引擎。Rust 引擎與腳本通知是同一份程式（`pine-rs/`），編成 WebAssembly 在瀏覽器裡執行（`pine-engine.wasm`），大型腳本的計算快約 10 倍以上，結果相同。

## 什麼時候用哪一個

- 歷史 K 線、盤中即時更新的圖與 K 棒回放都用 Rust 引擎，策略腳本也一樣。盤中與回放從上一次的結果接著算，不會從第一根重來。
- 分鐘圖的腳本只算最近 1 萬根，再往前補齊：1～10 分補到那一週、15 分補到那個月、30 與 60 分補到那一年的第一個交易日，和 TradingView 相同（2026-12-29 實測 12 檔、56 張圖，每張都核對倒數第 1 萬根的時間）。更早的 K 棒照樣畫，只是沒有腳本的標記；日 K 以上算全部。規則在 `web/src/pine-script-window.ts`。
- 自己指定週期的腳本（`indicator(timeframe = "W")`）、請求磚形圖這類價格圖、換算幣別、成交量分布與 Pine Seeds 也都能接著算。
- 以下情況自動用原本的引擎，畫面不會出錯：
  - Rust 引擎還不支援的寫法，例如用逐筆成交或秒當請求的週期（引擎在送出任何結果前就會說明，網頁再改用原本的引擎重跑）。
  - 瀏覽器太舊。需要能在 WebAssembly 裡等待資料（JSPI）：Chrome 與 Edge 137、Firefox 153、Safari 27、Samsung Internet 30 以上。
  - 引擎檔拿不到，或管理員選了原本的引擎。

系統管理員在「設定 › 進階分析引擎」二選一，存在 `settings` 的 `pine-chart-engine`（`{"engine":"rust"}` 或 `{"engine":"javascript"}`，沒有設定時是 Rust）。選「原本的引擎」時，伺服器不再送出 `/pine-engine.wasm` 與 `/pine-rust-worker.js`，會員重新整理網頁後生效。單一瀏覽器可以用 `localStorage['pine-engine'] = 'js'` 改用原本的引擎，方便比對。

## 怎麼運作

- `web/src/pine-engine.ts`：每次編譯與執行開一個不透明來源的沙箱與背景程式；`pine-rust-worker.ts`、`pine-wasm.ts` 是 Rust 版的背景程式。
- 盤中與回放的每一筆更新，引擎只告訴網頁圖上哪裡變了（`web/src/pine-model-patch.ts` 合併），不重送整張圖；大型腳本的 1 分圖一份就有 19 MB。第一次的圖以數字欄位傳送，不轉成文字。
- 盤中一次只算一筆更新。計算期間又有新報價時，同一根只留最新的；換到新的一根時，前一根的收盤一定會算到。
- 今天的圖在回放中以靜態方式計算（`web/pine-vela-replay-build.ts`），週線、月線只看得到回放當時的價格；回放結束後恢復即時。
- 引擎需要行情時暫停，頁面抓好再繼續，不會重算。開始計算前先試走一根，把會用到的資料一次問完，所以多週期腳本不必一筆一筆等。
- 同一支腳本換股票、換週期、改參數時沿用編譯結果與背景程式（最多 60 秒、合計約 150 MB，最近一個一定保留）。
- 改「動態資料請求」這個屬性時會改用原本的引擎。

## 建置與上線檢查

- 映像在 `pine-rust` 階段編出 `pine_wasm.wasm`，網頁建置以環境變數 `PINE_ENGINE_WASM` 帶入；沒有設定就不會附上 Rust 引擎，網站照常使用原本的引擎。
- 發行檢查用 1,326 支腳本跑五種情況：改參數再改回、日 K 與 60 分的最後一根未收盤、日 K 連續三次即時更新、60 分回放。
- 正式建置要求 `reports/pine-browser-engine.json` 的三個雜湊（引擎、背景程式、原本的引擎）與這次的檔案相同，而且沒有未說明的不同（`web/scripts/pine-browser-engine.mjs`）。引擎有任何改動都要重新產生：

  ```
  node web/tests/browser/pine-browser-engine.cjs web/dist/pine-preview reports/pine-browser-engine.json
  ```

  這份網頁要用映像裡編出來的引擎檔建置，雜湊才會相同。直接從映像的 `pine-rust` 階段取出，不要另外編一份：這個階段會先用正式站的 Node 重新產生時區表 `zones.txt`，少了這一步，編出來的檔案就不同（2026-12-29 發生過，建映像時被擋下）。

  ```
  git -c core.autocrlf=false archive HEAD | docker build --target pine-rust -t twstock-local:pine-rust-check -
  docker run --rm -v <輸出資料夾>:/out twstock-local:pine-rust-check cp /src/target/wasm32-unknown-unknown/wasm/pine_wasm.wasm /out/
  ```
- 映像會替較大的檔案附上 brotli 與 gzip 版本（`web/scripts/precompress.mjs`），伺服器依瀏覽器送出。

## 已知的差別

- 自己指定週期又請求資料的腳本，在回放開始時，原本的引擎會把同一則警示送兩次，Rust 引擎只送一次。
- 約 1% 的腳本在內部的變數清單多一個從未執行的分支裡的變數，畫面沒有差別。
- 迴圈時間上限是 500 毫秒：原本的引擎會超時的迴圈，Rust 引擎可能算得完。
- 函式一層呼叫一層約 200 層以上時，瀏覽器的堆疊可能不夠，會改用原本的引擎。
