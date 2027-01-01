# 我的帳號與品牌郵件

點擊側欄底部的頭像或姓名可開啟「我的帳號」。抽屜與目前頁面分開，關閉後保留原頁面；收合選單仍可點擊頭像。手機採全畫面。設定頁只保留管理者的資料來源、寄信服務及診斷。

## 個人資料與安全

- 基本資料可修改顯示名稱，以及新增、更換或驗證 Email；帳號、角色、會員狀態與加入日期唯讀。
- 變更 Email 前確認目前密碼及未使用的 OTP，或用[通行密鑰](passkeys.md)確認。六位數 Email 驗證碼有效 15 分鐘、最多五次錯誤、每分鐘可重寄一次、每小時五次；重寄撤銷舊碼。
- 未完成驗證前原信箱與登入方式不變。成功時在同一交易中更新 Email、驗證狀態、認證版本與稽核紀錄，並重新檢查唯一性。
- 成功後輪替目前 Session／CSRF、撤銷其他登入與未完成認證挑戰；目前登入沿用原到期時間。驗證器及既有備援碼不受單純信箱變更影響。
- 申請只對發起的登入開放。密碼變更、停權、驗證器更換或其他認證版本更新使其失效。關閉抽屜不取消已寄出的 Email 申請，可重新開啟完成或明確取消。
- 修改密碼、驗證器更換、備援碼與通行密鑰的管理都在抽屜裡。修改密碼成功後仍撤銷全部登入。
- 未儲存編輯須確認放棄；驗證器更換取消後保留原驗證器。一次性備援碼未確認保存時，不允許關閉或切換頁籤。

## 郵件模板

`internal/mailer` 的共用渲染器提供 `registration`、`email_change` 與 `notification`，版本為 `brand-2026-11-v3`。註冊寄信、信箱變更、管理者測試及主機工具都使用相同渲染器。

HTML 使用表格、行內 CSS、最大 600px 的白色內容卡片與深藍金色品牌頁首。K 線 PNG 隨程式版本保存，以 CID 內嵌，不要求網站對外提供圖片。信件不包含 localhost 網站連結；關鍵資訊與驗證碼均為文字。

收件匣摘要優先使用各模板的用途說明，不含驗證碼；HTML 在頁首之前提供隱藏預覽文字與補白，純文字版也以相同摘要開頭。Logo 與旁邊的「暮盤」品牌文字重複，因此圖片使用空白替代文字及裝飾角色，避免 Apple Mail 將「金色 K 線」當作摘要。保留已驗證的 iPhone 配色。這只影響新寄出的郵件，實際摘要長度由收件 App 決定。參考：[Litmus 郵件預覽文字說明](https://www.litmus.com/blog/the-ultimate-guide-to-preview-text-support)。

信件外層是 `multipart/alternative`，第一段為純文字，第二段是 `multipart/related`（HTML 與 PNG）。規格依據 [RFC 2046](https://www.rfc-editor.org/info/rfc2046/) 與 [RFC 2387](https://www.rfc-editor.org/info/rfc2387/)。動態內容使用 Go `html/template` 跳脫。

「設定 → 寄信服務與品牌模板」提供兩款驗證信、桌面／手機預覽，以及寄送所選模板。預覽使用固定示範碼 `000123`，主旨與內文標示「模板預覽」，不建立任何驗證挑戰。網頁預覽把同一張 PNG 轉為內嵌 data URL；真正寄送使用 CID。

主機工具可沿用已保存的加密設定，不再輸入 Token：

```text
go run ./cmd/mail-config -send-saved-test <已確認的測試收件地址> -template registration
go run ./cmd/mail-config -send-saved-test <已確認的測試收件地址> -template email_change
```

工具須能存取應用程式資料庫與既有主密鑰。`MAIL_MASTER_KEY` 可指定既有檔案，未指定時使用 `/var/lib/twstock/master.key`。不存在時拒絕寄送，不建立替代主密鑰。

## 部署及驗證

`013_account_profile.sql` 只新增 `email_changes`，不改寫既有帳號或股票資料。部署 API 即可；下載、即時、回測及選股程序無須重啟。

Go 整合測試使用獨立 PostgreSQL schema、合成會員與測試寄信器。TLS SMTP 測試核對真正 MIME 結構、中文與前導零，涵蓋拒絕與斷線。真實收件匣的顯示結果另由收件者確認，不能以 SMTP 接受提交代替送達。

備份保留會員／驗證／郵件相關表、主密鑰及環境設定，manifest 指向同日完整資料庫備份。增量快照不能當作完整股票資料備份；復原時先確認各備份涵蓋範圍，避免覆寫後續匯入行情。

## iPhone 內建郵件配色修正

2026-11-07：補上 `color-scheme: only light` 與 Apple Mail 相容的配色宣告，保留原先「淺色內文＋深藍金色頁首」。品牌頁首使用明確 `bgcolor`、固定背景色／同色漸層；標題與副標明確指定文字填色，並提供深色偏好下的品牌配色。

現有 CID PNG、純文字、驗證碼與模板共用流程不變。此修正僅影響新寄出的郵件，已寄出的信不會自動更新。Apple Mail 裝置實測需由收件者確認，瀏覽器預覽不能代替 iPhone 郵件實測。

參考：[WebKit 的配色模式定義](https://bugs.webkit.org/show_bug.cgi?id=191319)、[Can I email 配色支援](https://www.caniemail.com/features/css-color-scheme/)、[Litmus 郵件深色模式指南](https://www.litmus.com/blog/the-ultimate-guide-to-dark-mode-for-email-marketers)。
