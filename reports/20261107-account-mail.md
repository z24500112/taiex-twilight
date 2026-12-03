# 個人帳號抽屜與品牌郵件驗收

## 已交付

- 680px 帳號抽屜、手機全畫面、頭像／姓名入口、獨立登出、焦點限制與返回、未儲存確認。
- 顯示名稱更新、信箱變更與驗證、密碼確認欄位、OTP 與備援碼搬移；一般會員隱藏設定。
- 兩款品牌驗證模板、一般通知框架、CID PNG、純文字替代內容、管理者預覽及主機共用工具。
- migration 013 與 OpenAPI 合約。

## 驗證證據

- 完整 `go test ./... -count=1` 通過，包含 PostgreSQL 整合測試。最後通知純文字品牌修正後，再次執行 `go test ./internal/mailer -count=1` 通過。
- 額外的每小時寄送上限與失敗回應整合測試通過。Postman CLI 未初始化／登入，本輪 API 驗證使用 Go HTTP 與隔離 PostgreSQL 測試；未宣稱執行 Postman collection。
- 前端 46 項測試及 TypeScript／Vite 建置通過。既有主 bundle 大小警示仍存在，不影響建置。
- 信箱新增、錯誤五次、每分鐘／每小時重寄上限、寄送失敗的安全回應、重寄舊碼失效、到期、跨 Session 不可消耗、重複信箱再檢查、CSRF、角色限制、並行提交一次成功、密碼變更撤銷挑戰均通過。
- 確認信箱成功後只保留目前新 Session，CSRF 更新，原期限精確保持。
- 郵件測試涵蓋 HTML 跳脫、中文、長名稱、前導零、PNG 可解碼、alternative／related／CID 結構、無 localhost 連結與郵件標頭注入拒絕。
- 瀏覽器在隔離測試帳號驗收 1440px 桌面與 390px 手機；抽屜寬 680／390px，手機內容無橫向溢出。
- 已操作姓名儲存、未儲存確認、Escape 關閉與焦點回到「我的帳號」、Shift+Tab 限制、備援碼未保存阻擋關閉／換頁、一般會員無設定入口。未修改真實管理者的密碼、OTP 或 Email。
- 測試服務已結束，隔離 schema 清理完畢；正式會員仍為 1 位。

畫面：`account-drawer-desktop.png`、`account-drawer-mobile.png`、`email-template-mobile.png`。截圖皆使用合成會員。

## 正式部署

- 備份：`backups/20261107-021739-account-mail`；包含相關表、主密鑰與 `.env`。manifest 指向同日完整備份 `backups/20261107-010733/database.dump`。
- `013_account_profile.sql` 已於 2026-11-07 02:18（台北時間）套用。
- 網站 API 健康檢查為 `ok`，Redis 為正常。前端 `index-ChLAWomq.js`／`index-D6fk0NsL.css` 已提供。
- 僅重啟 API；worker、realtime、backtest、screening 均保持運行（超過四小時）。背景任務為 2,848 筆完成、1 筆執行中。
- 註冊與信箱變更兩款模板預覽均已由 SMTP 接受提交；使用者已確認「兩封都收到，樣式正常」；金色 K 線 Logo、深藍頁首與驗證碼區塊完成實際收件驗收。預覽不建立真實驗證碼或信箱變更申請。
