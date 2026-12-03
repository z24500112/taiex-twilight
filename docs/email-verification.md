# 註冊信箱驗證與 Cloudflare 寄信

新會員依序完成：註冊 → 六位數 Email 驗證 → 管理者審核 → 密碼與驗證器登入。登入識別可用帳號或 Email，忽略首尾空白與大小寫；信箱必須唯一，兩種識別使用同一會員限流。Email 不取代 OTP，也不提供密碼或驗證器救援。

既有帳號（含沒有 Email 的管理者）維持原登入資格，未偽造信箱驗證時間。會員管理會區分「待驗證」「已驗證」「既有帳號・未提供／尚未驗證」。新會員未完成信箱驗證時，前後端都禁止啟用帳號。

## 管理者設定

於「設定 → 寄信服務與品牌模板」填寫寄件 Email、寄件名稱及 Cloudflare API Token，勾選啟用後儲存。固定連線規格：

- 主機：`smtp.mx.cloudflare.net`，連接埠 `465`，直接 TLS。
- SMTP 帳號：`api_token`；密碼為有 `Email Sending: Edit` 權限的 API Token。
- 寄件網域須先在 Cloudflare Email Service 啟用 Email Sending。
- Token 使用既有主密鑰 AES-GCM 加密並綁定獨立用途，API 僅顯示遮罩。留空維持原值。
- 儲存後填入測試收件 Email，選擇模板後按「寄送此模板測試信」。SMTP 接受提交不保證信箱送達，須確認收件匣、垃圾郵件及供應商紀錄。

依據 [Cloudflare SMTP 官方文件](https://developers.cloudflare.com/email-service/api/send-emails/smtp/)。2026-11-07 已設定真實寄件信箱、完成 SMTP 提交並由使用者確認收到測試信。程式回歸測試仍只使用隔離信箱與 TLS SMTP 測試伺服器。

未啟用寄信時仍保存註冊申請並清楚提示，不能略過驗證。設定好後，新會員使用帳號或 Email 加密碼重新登入，即可重新取得驗證信。沒有背景大量補寄，避免設定一保存就向既有名單寄信。

## 驗證碼與挑戰

- 驗證碼有效 15 分鐘、單次使用；保留前導零。每個挑戰最多 5 次錯誤。
- 同一會員每分鐘最多寄送一次、每小時最多五次，計數持久化在 PostgreSQL；重送撤銷舊碼。
- 獨立 `twstock_email` HttpOnly／SameSite Strict Cookie；HTTPS 啟用 Secure。修改請求須使用挑戰自己的 CSRF。
- 資料庫僅保存挑戰雜湊及綁定挑戰的碼雜湊，不保存明碼；碼、密鑰、SMTP 詳細錯誤不寫入日誌或回傳前端。
- 密碼／狀態變更、停權會使挑戰失效；成功消耗與會員驗證時間在同一交易提交。並行驗證最多成功一次。
- 驗證成功不核發登入 Session，仍需管理者核准及 OTP。

## 部署與復原

`012_email_verification.sql` 為增量 migration；上線前確認沒有大小寫不同但相同的 Email。唯一索引衝突時停止 migration，由管理者查核，不自動合併會員。

部署前保存資料庫及主密鑰。若同日已有完整資料庫備份，可另保存這次修改涉及的 `users`、`sessions`、`member_audit`、`password_resets`、OTP 表及 `schema_migrations` 增量快照，並在 manifest 指向完整備份；增量快照不能當作完整市場資料備份。

此更新只需部署 API，無須重新啟動下載、即時、回測或選股工作程序。既有已通過 OTP 的 Session 保留。

## 主機設定工具

`cmd/mail-config` 使用 Cloudflare 官方 Go SDK v7.14.0 唯讀查核 Token 與寄件網域。Token 僅透過標準輸入 JSON 接受，不作為命令列參數、環境變數或程式常數；不要將含 Token 的 JSON 儲存到版本控制或一般設定檔。

預設僅查核；`-save` 加密保存寄件設定但保持停用；加上 `-send-test` 會寄送一封明確指定收件者的測試信，SMTP 接受後啟用。輸入欄位為 `token`、`from`、`name`、`to`。工具須可存取既有主密鑰與資料庫，沒有網頁登入繞過入口，也不修改 Cloudflare DNS 或帳戶權限。

SDK Token 查核已確認 active；此 Token 的寄件網域查詢未取得可用結果，未擴增權限。實際 SMTP 寄送與使用者收件確認已完成。

個人帳號抽屜、信箱變更及共用品牌模板見 [帳號與郵件說明](account-and-mail.md)。
