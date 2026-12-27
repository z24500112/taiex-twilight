# 雙入口與忘記密碼

`.env` 的正式網址與額外入口分開設定：

```dotenv
PUBLIC_ORIGIN=https://stock.z24500112.tw
ADDITIONAL_ORIGINS=http://localhost:8080,http://127.0.0.1:8080
```

只更新 API：`docker compose up -d --no-deps api`。Cloudflare Tunnel 保持原路由，Docker 仍綁定 `127.0.0.1:8080`。健康檢查會使用正式 Host，無需新增例外入口。

三個入口各自登入，不設跨網域 Cookie。公開 HTTPS 的 Session、OTP 及 Email 驗證 Cookie 帶 Secure；本機 HTTP 使用相容設定。所有 Cookie 為 HttpOnly、SameSite=Strict。Host 只能命中允許清單；有 Origin 的修改請求必須與目前入口完全一致，並保留原本的 CSRF 檢查。不採信任意 X-Forwarded-* 或 CF-Connecting-IP，IP 限流以直連來源為準；經 Tunnel 的使用者可能共用同一來源限額。

## 會員使用方式

1. 登入頁按「忘記密碼」，輸入帳號或 Email。
2. 系統一律顯示相同回應。啟用或待審核會員且已有驗證信箱時，才寄送重設信。
3. 開啟最新信件的連結，輸入新密碼與確認密碼。連結 30 分鐘內有效，只能成功使用一次；預覽或開啟連結不會消耗。
4. 完成後所有登入及未完成認證挑戰失效，另寄密碼變更通知。重新登入仍須原 OTP；待審核會員仍須審核。失去驗證器請使用備援碼或管理者的 OTP 重設流程。

沒有信箱、尚未驗證、被拒絕或停權的會員不會收到自助重設信，需聯絡管理者。管理者原有產生連結功能保留，統一使用正式網址。

## 寄送、限制與診斷

- `POST /api/v1/auth/forgot-password` 接受 `identifier`，一般回覆 202，不揭露帳號、信箱或重設連結。每會員 60 秒一次、每小時五次，帳號與 Email 共用限額；每個來源位址每 10 分鐘最多 50 次。
- 登入、註冊、重設密碼與兩步驟驗證都另有來源位址的次數上限，全站合計為 20 倍。經對外通道進來的訪客以 `CF-Connecting-IP` 計算（第 6 版位址以 /64 網段計算），否則所有訪客都是通道的同一個位址，一個人就能用完全部人的次數。
- PostgreSQL `account_mail_queue` 保存申請、版本與寄送狀態。API 有獨立寄信處理程序，不由下載 worker 領取。首次立即處理，失敗後隔 1 分鐘、5 分鐘重試，最多三次。寄送租約 2 分鐘，重啟會接續；重試重新產生憑證並作廢前次。
- 佇列不存明文憑證、連結或郵件內容；憑證使用 32 bytes 安全亂數，`password_resets` 僅存雜湊。一般日誌不記錄供應商回應、驗證碼或憑證。
- Email、密碼、OTP、角色或狀態變更會使版本不一致的憑證失效。成功消耗憑證、更新密碼與撤銷其他憑證在同一交易內完成。
- 管理者在「設定 → 寄信服務 → 最近帳號郵件寄送狀態」查看最近 20 筆、嘗試次數、下次重試及中文錯誤原因。三次失敗後檢查設定，再請會員重新申請。
- 新增 `password_reset` 品牌模板，沿用 CID Logo、HTML／純文字、iPhone 深色模式及摘要。設定可預覽桌面／手機並寄測試信。示範連結的憑證是 `preview-only`，沒有資料庫紀錄，不能重設帳號。
- 主機預覽工具：`go run ./cmd/mail-config --send-saved-test <明確指定收件地址> --template password_reset`，使用既有加密設定。

## Migration 與驗證

`015_password_recovery.sql` 擴充憑證發起方式、認證版本、寄送狀態與持久化寄信佇列，部署時作廢所有舊格式未使用連結。管理者需重新產生。升級前備份會員認證相關資料、`.env` 與 `master.key`；保存完整資料庫備份作為還原基礎。

`internal/httpapi/password_recovery_test.go` 以隔離 PostgreSQL schema 驗證帳號／Email 共用限額、條件與未知帳號一致回應、並行單次消耗、到期／版本失效、重試／中斷復原、Session 撤銷、OTP 與待審核狀態保留。`origins_test.go` 檢查跨入口／偽造來源拒絕；郵件測試檢查品牌 HTML、純文字、無效預覽、CID 及 TLS SMTP 流程。正式會員的密碼與 OTP 操作由本人驗收。

設計參照 [OWASP Forgot Password Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html)。
