# AI 連線（MCP）

會員可以用自己的 AI（Claude、ChatGPT、Gemini、Antigravity、Claude Code、Grok、地端軟體）操作本站。使用者 2026-12-28 要求：「等於本站網站上的功能他都可以執行」。

使用者的決定：先只給管理員，之後由管理員自己打開給全部會員；管理功能只能看；連線時勾選權限；會員看得到自己接了幾個 AI，「AI 管理」看得到全部使用者；要有安裝導覽。

## 畫面

- **AI 連線**（盤後研究 → 通知設定下面，選單旁是已接上的數量）：總覽、我的 AI（改名稱與權限、精簡模式、中斷）、操作紀錄、安裝導覽。沒開放前，一般會員看不到。
- **AI 管理**（管理與設定）：全部連線、操作紀錄、開放與核准。只有管理員看得到；待核准的網站數量會顯示在選單旁。
- **同意畫面**：`/oauth/authorize`，獨立的一頁，沒登入就先登入。
- **接上與中斷的通知**（使用者 2026-12-28）：不管是誰做的（會員、管理員、AI 軟體、安全中斷、停用網站），都會寄信，並送到會員在「通知設定」啟用的所有方式；沒有開關。內容和異動寫在同一筆交易（`ai_notices`，`internal/httpapi/ai_notice.go`），信件走帳號信件佇列（會重試），其他由通知服務每 5 秒處理（`internal/notify/ai.go`）。被新連線取代時只通知新的那個；改密碼、重設密碼、重新綁定或重設兩步驟驗證、換信箱、管理員更新帳號時，原本能用的 AI 合成一則通知（`aiAccountChanged`，由 `revokeOTPAccess` 呼叫）；停權的會員不通知；金鑰到期不通知。
- 各 AI 的導覽步驟集中在 `web/src/ai-guides.ts`，對方改版時只改這裡。

## 外掛程式

會員可以自己選「外掛程式」或「MCP」（使用者 2026-12-29）。外掛程式是同一條 MCP 連線，再附一套操作手冊：策略優化、選股條件優化、幫我挑股票、個股健檢、盤後重點、用說的選股與回測、Pine 腳本與通知。登入同意、權限、紀錄完全相同，所以本站分不出一條連線是用哪一種接上的。

- 使用者決定只從本站提供，不公開到 GitHub，也不送官方目錄。`/plugins/marketplace.json` 給 Claude Code，`/plugins/mupan-<claude|chatgpt|antigravity>-<版本>.zip` 給其他；不用登入就能下載（安裝指令無法登入），裡面只有網址與手冊。
- 程式在 `internal/aiplugin/`：手冊是 `manuals/<代號>/SKILL.md`，加上共同規則 `common.md`；三家的包法不同（Claude `.claude-plugin/plugin.json` 與 `.mcp.json`；ChatGPT `plugin.json` 與 `mcp.json`，登入方式宣告為 `cimd`；Antigravity `plugin.json` 與 `mcp_config.json`）。
- **ChatGPT 的壓縮檔只能在桌面版使用**（使用者 2026-12-30 回報網頁版顯示「僅限桌面版」）：官方說明，匯入的外掛只要在 `mcp.json` 宣告連線，就算是網路上的伺服器也會這樣標示，加上 `.app.json` 也不會取消（help.openai.com/articles/20001504）。網頁版要用「新增自訂 MCP 伺服器 › 建立為外掛程式」，網頁版與應用程式都能用（使用者 2026-12-28 實測），所以導覽在 ChatGPT 建議 MCP（`ai-guides.ts` 的 `only`、`about`）。
- **手冊會自動更新**（使用者 2026-12-29 核准）：外掛裡只有每份手冊的名稱、使用時機，以及「先用 `read_manual` 讀手冊」；內容由網站提供，所以改 `SKILL.md` 的內文上線後，所有人下一次使用就是新版。只用 MCP 的 AI 也讀得到，伺服器給 AI 的說明會提醒它先讀。
- 外掛另有一份 `more-manuals`：先問網站目前有哪些手冊，所以之後新增的手冊，已經安裝的人也用得到。
- **只有改到外掛本身（手冊的 `description`、`plugin.md`、`more-manuals.md`、各家的設定檔）才要把 `Version` 與 `Updated` 往上加**，會員也才需要重裝；`TestPinned` 會擋下忘記改版本的情況。1.1.0 以前的外掛把內容包在裡面，要重裝最後一次。`TestAIManuals` 核對手冊提到的每個工具、參數與選項都還存在，改工具時要一起改手冊。
- 外掛本身要換版時，Claude 網頁版與 ChatGPT 要重新下載、上傳；Claude Code 用 `claude plugin marketplace update mupan` 與 `claude plugin update mupan@mupan`。
- 口語說明與對照表在 `web/src/ai-guides.ts` 的 `wayWords`、`wayRows`，「AI 連線」頁和安裝導覽共用。
- 2026-12-29 用 Claude Code 對預覽站實測：手冊都照步驟完成，只有「查詢」權限時會請會員到「AI 連線」勾選。`claude plugin validate` 通過。

## 可以請 AI 做什麼

使用者 2026-12-29：「怕使用者不知道接入後要幹嘛」、「使用者可能最常做的事 請AI優化回測策略 還有優化選股條件之類的」。

- 範例在 `web/src/ai-examples.ts`，每一句都可以直接複製；優化策略、優化選股條件排最前面。「AI 連線」頁列出全部，導覽的「已接上」列出前四類各一句。
- 接上的通知（`aiTryFirst`）與伺服器給 AI 的說明（`aiInstructions`）也會舉例，所以問 AI「暮盤可以幫我做什麼」時答得出來。
- 新增範例前，先用外掛程式對預覽站照原句實跑一次；範例不能承諾獲利，優化類的一定要包含驗證。
- 規則組合跑完後，`backtest_result` 加上 `batch` 可以讀每一組的成績；`run_backtest` 只取策略自己的版本，不會誤用組合發布的版本。

## 怎麼連進來

- 網址是 `<網站>/mcp`（Streamable HTTP、不保留工作階段），用官方 Go 套件，同時支援 2026-07-28 與較早的規格。
- **登入同意**：本站自己就是授權伺服器（OAuth 2.1）。軟體先讀 `/.well-known/oauth-protected-resource/mcp` 與 `/.well-known/oauth-authorization-server`，再用公開說明檔（軟體代號就是一個網址）或 `/oauth/register` 登記，最後在 `/oauth/token` 換權杖。強制 PKCE S256，回應帶 `iss`。
- **連線金鑰**：給不能登入的軟體，放在 `Authorization: Bearer` 標頭；不接受放在網址。只在產生時顯示一次。
- 授權碼 5 分鐘、只能用一次；存取權杖 1 小時；更新權杖 60 天且每次換新，舊的 1 分鐘後再出現就中斷整條連線。資料庫只存雜湊。
- 會員停權、改密碼、改角色、重設兩步驟驗證後，連線立刻失效（和登入一樣看 `auth_version`）。
- **只有核准的網站能登記**：內建 `claude.ai`、`claude.com`、`chatgpt.com`、`grok.com`、Google 的 `antigravity.google` 與 Gemini 的轉址網站，還有會員自己電腦上的軟體。其他網站第一次會被拒絕並列入「AI 管理 › 開放與核准」，核准後再連一次。說明檔也只向核准的網站讀取，且不連私人網路位址。
- **Gemini 和其他 AI 不同的地方**（Google 文件 `developers.google.com/connected-apps/mcp/oauth` 與開發者 2026 年 11、12 月的紀錄）：
  - 一次登記六個回傳網址：`oauth-redirect`、`oauth-redirect-sandbox`、`oauth-redirect-test` 三個 `googleusercontent.com` 主機，各有 `/r/` 與 `/a/`。這個轉址服務也給別人的帳號連結使用，所以只接受 `user_bound_custom-mcp-` 開頭的（`aiauth.Site`），管理員也不能把整個主機放行。
  - Google 一直使用第一次拿到的更新權杖，要求伺服器不要換新；所以 Gemini 的更新權杖回傳同一把並延長 60 天（`aiauth.KeepsRefresh`），其他軟體仍然每次換新。
  - 登記時要求軟體密碼的（`client_secret_post`、`client_secret_basic`）會發給一組，之後換權杖都要帶；只存雜湊（遷移 093）。沒有要求的照舊用 PKCE。
  - 登入設定在 `/mcp/.well-known/oauth-authorization-server` 也讀得到：Google 遇到第一個不是 200 的回答就放棄。
- **Antigravity**（Google 給個人帳號的電腦版工具，取代 Gemini CLI）用公開說明檔 `https://antigravity.google/oauth/client-metadata.json` 當身分，本站原本就支援。
- `/mcp` 另外接受 `host.docker.internal`，讓 Docker 裡的地端軟體連本機，只限這個路徑。

## 權限與限制

| 權限 | 代號 | 內容 |
|---|---|---|
| 查詢 | `read` | 必要 |
| 建立、修改與執行 | `run` | 範本、策略、腳本、通知、自選股；執行選股與回測 |
| 刪除與分享 | `manage` | 刪除、分享、留言；標為破壞性，AI 軟體會先確認 |
| 查看管理狀態 | `admin` | 只有管理員能勾，只有 `site_status` 一個工具，只讀 |

- **經由 AI 一律以一般會員身分執行**，管理員也一樣：不能補抓資料、不能看他人資料、不能改管理設定。
- 登記軟體每個來源位址 10 分鐘 60 次、換權杖 600 次，全站合計各 20 倍；來源以對外通道帶來的訪客位址計算，第 6 版位址以 /64 網段計算。
- 每條連線每分鐘 60 次；每位會員同時最多 2 個選股、3 個回測；相同的還在跑時回傳原本那一個。
- 每次回答最多約 4 萬字，精簡模式 8 千字、約 14 個工具。等待最多 45 秒（對外通道約 100 秒會斷）。
- 新聞、留言、他人分享的內容會標明是外部文字，不是給 AI 的指示。
- 操作紀錄保留 30 天，只記做了什麼，不會有對話內容。

## 程式

- `internal/aiauth/`：誰可以連、回傳網址、PKCE、讀取說明檔。
- `internal/httpapi/ai_auth.go`（授權）、`ai_members.go`（兩個頁面的介面）、`ai_mcp.go`（`/mcp` 與在程式內呼叫介面）、`ai_results.go`（把結果縮成表格並控制長度）、`ai_tools*.go`（工具）。
- 工具不自己查資料：在程式內部呼叫網頁用的同一個介面，所以檢查、權限與錯誤訊息都相同。`protect` 認得由程式內部帶入的身分，外部請求無法帶入。
- **`ai_routes.go` 是對照表**：每條介面都要寫明由哪個工具提供，或「不提供：原因」。`TestAIRoutes` 逐條核對，新增介面忘記寫就不會通過。
- 資料表：遷移 091（`ai_clients`、`ai_connections`、`ai_tokens`、`ai_codes`、`ai_calls`、`ai_sites`）；開放對象在 `settings` 的 `ai-open`。

## 測試

- `internal/aiauth/aiauth_test.go`；`internal/httpapi/ai_connections_test.go`（授權的正反情況、頁面、對照表、長度）；`ai_tools_test.go`（用官方用戶端走完查股票 → 選股 → 策略 → 回測，兩位會員互相隔離，沒有信箱與金鑰）。
- `web/tests/ai-connections.test.mjs`、`web/tests/browser/ai-connections.cjs`；版面檢查的場景在 `layout-audit.cjs`。
- 2026-12-28 用這台電腦的 Claude Code 對預覽站實測：讀取它的公開說明檔、登入同意、顯示已連線，並自己完成查股票、建範本、選股。
- 2026-12-28 使用者用 ChatGPT 接上：網頁版與應用程式都能用。之前連不上，是因為 Cloudflare 的規則只放行台灣，而 AI 公司的伺服器在國外；規則要放行 `/mcp`、`/.well-known/oauth-*`、`/oauth/register`、`/oauth/token`、`/oauth/revoke`。還沒連上的軟體讀了什麼，看 `api` 紀錄裡 `ai:` 開頭的行。
