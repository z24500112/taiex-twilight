# 通行密鑰

使用者 2027-01-02 要求並核准：會員可以用指紋、臉部或螢幕鎖登入，不必輸入帳號、密碼和驗證碼。

**使用者的決定**

1. 通行密鑰直接登入，同時取代密碼和驗證碼。
2. 帳號的敏感操作也能用通行密鑰確認；原本的「密碼加驗證碼」照樣可以用。
3. 用密碼登入後，還沒有通行密鑰的人提醒一次：現在設定、下次再說、不再提醒。
4. 只支援正式網址。

## 會員使用方式

- **設定**：「我的帳號 → 通行密鑰 → 新增通行密鑰」。登入超過 10 分鐘時要先確認身分。每人最多 10 把，可以改名。
- **登入**：登入頁的「使用通行密鑰登入」，或點帳號欄位，從瀏覽器列出的通行密鑰選一把。
- **確認身分**：新增通行密鑰、更換信箱、更換驗證器、重新產生備援碼、管理者重設會員驗證器，都可以改用通行密鑰。驗證器遺失但通行密鑰還在時，會員可以自己重新綁定，不必找管理者。
- **移除**：用它登入的其他裝置立刻登出，目前這台不受影響。裝置遺失時先做這一步。
- 密碼和驗證器必須保留，是通行密鑰不能用時的備援；新會員的申請、審核與綁定流程不變。

## 哪些網址可以用

通行密鑰綁定網域名稱，規格不允許數字網址，所以 `127.0.0.1:8080` 不能用。網域取自 `PUBLIC_ORIGIN`，只有目前的網址就是它時才開放；其他入口在登入頁和「我的帳號」顯示正式網址的連結。沒有設定 `PUBLIC_ORIGIN` 時，`localhost` 可以用（開發與測試）。

**更換正式網域會讓所有通行密鑰失效**，會員要用密碼登入後重新設定。

## 安全規則

- 規格是 WebAuthn，驗證用 `github.com/go-webauthn/webauthn`，不自己寫。要求裝置可以自己列出憑證（不必先輸入帳號），並且**一定要確認本人**；裝置沒有確認就拒絕。單一裝置同時是「持有的東西」和「本人」，符合 [NIST SP 800-63B](https://pages.nist.gov/800-63-4/sp800-63b.html) 第二級的要求；由密碼管理工具同步的也可以（[附錄 B](https://pages.nist.gov/800-63-4/sp800-63b/syncable)）。
- 伺服器出的題目存在 `passkey_challenges`，只存雜湊，10 分鐘到期，答一次就刪除，答錯也一樣。題目分登入、新增、確認三種，不能混用；新增和確認的題目另外綁定發問的那個登入。
- 登入後能不能進來，和密碼登入看同樣的條件（`loadOTPUser`）：停權、待審核、信箱未驗證、驗證器待重設都進不來。
- 裝置有使用次數而且倒退時，可能有複製品：拒絕登入，並寫進會員紀錄。同步型的通行密鑰次數永遠是 0，不受影響。
- 次數限制：登入每個來源位址 10 分鐘 60 次；確認身分答錯和驗證碼答錯合計，10 分鐘 10 次。
- 只保存公開金鑰、裝置種類和名稱。交給裝置的會員識別碼是隨機的，不是會員編號。
- **改密碼、忘記密碼重設**：通行密鑰保留（修改密碼的頁面有提醒和連結）。**管理者或主機重設驗證器**：通行密鑰全部移除，因為手機遺失時通常兩樣一起不見。
- 新增、移除都會寄信，並送到會員在「通知設定」啟用的方式，沒有開關；和 AI 連線共用 `ai_notices`（`topic='passkey'`）。
- AI 連線不提供任何通行密鑰介面（`ai_routes.go`）。

## 程式

| 位置 | 內容 |
|---|---|
| `internal/store/migrations/106_passkeys.sql` | `passkeys`、`passkey_challenges`、`sessions.passkey_id`（移除時一起登出）、`users.passkey_user`、`users.passkey_hint_off`、`ai_notices.topic` |
| `internal/httpapi/passkey.go` | 全部介面；`confirmPasskey` 由 `otp.go` 的 `stepUp` 呼叫；`dropPasskeys` 由 `createOTPReset` 呼叫 |
| `web/src/passkey.ts` | 瀏覽器物件與 JSON 互換、把瀏覽器的錯誤說成中文 |
| `web/src/components/Passkeys.tsx` | 登入按鈕、「我的帳號」分頁、提醒視窗、共用的確認身分表單 `ConfirmIdentity` |

介面（都在 `/api/v1/auth`）：

- `POST /passkey/login/options`、`POST /passkey/login`：登入，不需要先登入。成功的回應和 OTP 相同，另有 `passkey: true`。憑證已移除時回 401 與 `code: "passkey_unknown"`，網頁會通知瀏覽器不要再列出它。
- `GET /passkeys`、`POST /passkeys/options`、`POST /passkeys`、`PUT /passkeys/{id}`、`DELETE /passkeys/{id}`、`PUT /passkeys/hint`。新增前需要確認身分時，`/passkeys/options` 回 403 與 `code: "confirm_required"`。
- `POST /passkey/confirm/options`：取得確認身分的題目，答案放在原本介面的 `passkey` 欄位，取代 `password` 和 `code`。

新增第二把時，「確認身分」和「建立」分成兩次按鈕：有些瀏覽器要求每次叫出裝置都要有一次新的點擊。

## 測試

- `internal/httpapi/passkey_test.go`：用程式模擬的裝置，走完正常流程與所有必須拒絕的情況。
- `web/tests/passkey.test.mjs`：資料互換與錯誤文字。
- `web/tests/browser/passkeys.cjs`：真正的瀏覽器加上模擬裝置；先啟動 `TestPasskeyPreview`（網址是 `http://localhost:8081`）。
- 實際的手機和電腦由會員本人設定與驗收。
