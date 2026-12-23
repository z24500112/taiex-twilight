# 進階分析原始碼

此封裝提供網站圖表、編輯器、Pine 引擎接線、樣式、建置設定與依賴鎖檔。前端整合依 GNU AGPL v3 提供。授權文字隨網站的 `/pine-licenses/` 提供。執行 `npm ci` 及 `npm run build -- --mode pine-preview` 可建置相容性驗證版。開發模式使用 `npm run dev`。後端行情與帳號腳本儲存透過網站的 REST API 存取。

本階段的個股「進階分析」接受宣告 `//@version=6` 的原稿，v1 至 v5 暫緩支援。`reports/` 收錄台股逐棒比對、資料請求、繪圖與策略執行報告，也保留舊版本的歷史量測。預覽建置使用本次引擎及圖表元件的雜湊核對證據，並將台股 v6 各項的驗證狀態寫入 `pine-coverage.csv`。上游套件的發行檔與完整性雜湊記錄於 `package-lock.json`。

腳本通知在伺服器上另有以 Rust 撰寫的 Pine 引擎，依 PineTS 0.13.1 與本站的修改改寫，同樣以 AGPL v3 提供，原始碼在 `pine-rs/`，執行 `cargo build --release -p pine-host` 可建置。

本站隨附 TradingView 的 `ta/14`、`RelativeValue/4` 與 `ZigZag/9` 公開原始碼，各版本均保留原作者及 MPL 2.0 聲明。`ta/14` 匯入的 `RelativeValue/3` 使用本站依公開第 4 版改作的實作。可取得的第 3 版原生輸出、對照範圍及差異均列在台股相容性報告。[ta 發布頁](https://www.tradingview.com/script/BICzyhq0-ta/) · [RelativeValue 發布頁](https://www.tradingview.com/script/cZnSLls2-RelativeValue/) · [ZigZag 發布頁](https://www.tradingview.com/script/bzIRuGXC-ZigZag/) · [MPL 2.0 原文](https://mozilla.org/MPL/2.0/)

- [Vela 0.10.14，Apache 2.0](https://github.com/LuxAlgo/Vela/tree/3d2179bd01da000c4ffbf8c94d55d2011701254f)
- [Vela PineTS 0.3.4，AGPL v3](https://github.com/LuxAlgo/vela-pinets/tree/a369dc32947af22490e8437534aa741afb1ff125)
- [PineTS 0.13.1，AGPL v3](https://github.com/LuxAlgo/PineTS/tree/100357e4297209e4693a75b3f56005ce6a73b259)
- [OpenPineScript 0.2.0，GPL v3 或更新版本](https://github.com/be-thomas/OpenPineScript/tree/a796015632c9b1120fe55f285616adbb924f754e)
- [ml-matrix 6.12.1，MIT](https://github.com/mljs/matrix/tree/v6.12.1)
- [Apache Commons Math 3.6.1 對稱矩陣分解的 TypeScript 改寫，Apache 2.0](https://github.com/apache/commons-math/tree/MATH_3_6_1/src/main/java/org/apache/commons/math3/linear)
