# 腳本通知的兩個引擎

腳本通知可以用兩個引擎計算 Pine 腳本：原本的引擎（`pine-runtime.js`，與個股頁相同）和 Rust 引擎（`pine-rs/`，映像裡的 `/app/pine/pine-host`）。讀行情、組 K 棒、取最後一根的文字都是同一份程式（`web/src/pine-screen-host.ts`），只有計算腳本的部分不同。

## 選擇引擎

系統管理員在「設定 › 腳本通知引擎」選擇，存在 `settings` 的 `pine-rust-engine`：

| `mode` | 意思 |
|---|---|
| `auto`（預設） | 比對過結果相同的腳本用 Rust，其他用原本的引擎 |
| `javascript` | 全部用原本的引擎 |
| `rust` | 全部先用 Rust |

- `engine` 是 Rust 引擎檔案的 sha256，`scripts` 是比對過的腳本原文的 sha256。換了引擎版本或改了腳本，就要重新比對。
- 每檔股票計算前都會讀一次設定，變更從下一檔開始生效，不必重新啟動。
- Rust 不支援、計算失敗或程序結束時，那一檔自動改用原本的引擎重算，以原本引擎的結果為準。
- 每檔的結果在 `pine_notify_results.notes->>'engine'` 記下是否由 Rust 計算。

## 比對

`twstock pine-notify-compare <執行編號> [-both] [-parallel <檔數>] [代號,...]` 用 Rust 重算一次已完成的執行，和當時保存的結果逐檔比對；不同的才用原本的引擎以相同資料再算一次，比對每一個數字、文字、警示和請求根數。腳本可能會看現在時間，所以兩邊都以當時的時間計算。它不寫資料庫，全部相同才以 0 結束。

核准一支腳本（全市場相同之後）：

```sql
INSERT INTO settings(key,value)
SELECT 'pine-rust-engine', jsonb_build_object('engine','<pine-host 的 sha256>','scripts',jsonb_agg(DISTINCT encode(sha256(convert_to(source,'UTF8')),'hex')))
FROM pine_notify_rules WHERE id = ANY('{8}')
ON CONFLICT (key) DO UPDATE SET value=settings.value||excluded.value, updated_at=now();
```

## 安全

腳本是會員寫的。原本的引擎在 Node 的權限限制裡執行；Rust 引擎是獨立的程序，沒有環境變數，也沒有讀檔或連線的功能，每個程序最多使用 2 吉位元組記憶體。
