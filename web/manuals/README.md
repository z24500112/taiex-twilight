# 給會員下載的操作手冊

使用者 2026-12-29：「我需要暮盤 快速選股跟策略研究的操作手冊 可以放在網頁上讓使用者下載」。

- `quick-screening.html`、`strategy-research.html`：內容。`<fig 名稱 高度>說明</fig>` 會換成同名的截圖，高度是公釐，可以不寫。
- `manual.css`：版面（A4）。
- `manuals.cjs`：對預覽站拍截圖，再輸出 `web/public/manuals/*.pdf`。先照檔頭的說明開啟預覽站，並把示範會員改成一般會員、去掉股票名稱前的「驗收」。只改文字時用 `node manuals/manuals.cjs pdf`，截圖資料夾用 `SHOTS` 指定；只重拍幾張時用 `SCENES=s-overview,r-list`。
- 下載按鈕在 `web/src/components/ManualLink.tsx`（快速選股、策略研究、回測結果三頁）。

畫面或功能改了，手冊要跟著改，並把封面的月份往後改。
