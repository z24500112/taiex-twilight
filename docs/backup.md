# 自動備份

使用者 2027-01-02 核准：每天備份不能重新下載的資料，每週備份整個資料庫，放在另一顆硬碟。
在這之前最近一次完整備份是 2026-11-11，要自己手動執行。

## 備份了什麼、放在哪裡

位置是 `D:\twstock-backup`（使用者指定要先告知，同意後才建立；可用 `.env` 的 `BACKUP_DIR` 改）。

| 資料夾 | 時間 | 內容 | 保留 |
|---|---|---|---|
| `daily\日期` | 每天 01:30 | 會員、策略、範本、腳本、自選、通知設定、回測與選股的紀錄；大型資料表只存結構 | 14 份，每份約 80 MB |
| `weekly\日期` | 每週日 02:00 | 整個資料庫 | 3 份，每份約 56 GB |

每一份都有 `master.key`、`.env` 與 `manifest.json`。沒有主密鑰就解不開 FinMind Token 與通知設定，所以要一起保存。
備份檔以 zstd 壓縮，索引不存，還原時重建。

「大型資料表」列在 `scripts/backup/backup.sh` 的 `large` 與 `parted`：來源可以重抓或可以重算的行情、分點、回測 K 線、選股明細。
之後新增的資料表沒有列進去就會在每日備份裡，所以忘了列只會讓備份變大，不會漏掉。

## 怎麼執行

`compose.yaml` 的 `backup` 服務，用資料庫同一個映像（`pg_dump` 版本要和伺服器相同），限 4 個核心、最低優先。

- 電腦在 01:30 沒開，開機後會補做每日備份。每週備份只在 02:00～04:00 開始，錯過就隔天凌晨再做，最晚 08:00 停止，不影響開盤。
- 失敗隔 30 分鐘再試，一晚最多三次。
- 先寫到 `日期.partial`，整份讀回來檢查通過才改名；舊的那幾份在新的完成後才刪。只刪自己建立、檔名是日期且有 `manifest.json` 的資料夾。
- 寫入與讀回都經過 `put`、`get`：容器寫到 Windows 的硬碟，偶爾會回報「沒有記憶體」，稍後再寫就好，但 `pg_dump` 自己寫檔時遇到一次就放棄（2027-01-03 第一次完整備份就是這樣失敗的）。
- 硬碟空間不夠（上一份的 1.25 倍）就不開始。資料夾裡沒有 `.twstock-backup` 也不開始：硬碟不在時，Docker 會把東西寫進自己的虛擬磁碟。

第一次完整備份（2027-01-03）：資料庫 300 GB，備份 56 GB，匯出約 30 分鐘、讀回檢查約 8 分鐘，期間網站速度正常。

每次的結果記在 `backup_runs`。失敗、每日備份超過 50 小時沒有新的、每週備份超過 9 天沒有新的，
通知程式會在早上 8 點以後告訴管理員（`internal/notify/backups.go`），送到管理員設定好的通知方式。

**備份進行中不要上線新版本**：資料表升級會等備份放開鎖定，期間網站讀不到那張表。

手動執行一次：

~~~powershell
docker compose exec backup bash /app/backup.sh daily
docker compose exec backup bash /app/backup.sh check weekly/2027-01-03
~~~

## 還原

先還原成另一個資料庫，不會動到目前的網站：

~~~powershell
docker compose exec backup bash /app/backup.sh restore weekly/2027-01-03 daily/2027-01-08
~~~

第二個參數是比較新的每日備份，可以不給。兩份都給時，資料表結構與小的資料表用每日備份，大型資料表用每週備份；
中間被刪掉的任務留下的資料列不保留。完成後資料庫名稱是 `twstock_restored`（用 `RESTORE_DATABASE` 改）。需要和資料庫一樣大的空間。

確認內容沒問題，再換成正式使用：

~~~powershell
docker compose stop api worker analysis minute realtime market backtest screening notify pine backup
docker compose exec postgres psql -U twstock -d postgres -c "ALTER DATABASE twstock RENAME TO twstock_old" -c "ALTER DATABASE twstock_restored RENAME TO twstock"
docker compose up -d
~~~

換了電腦或 Docker 整個重裝時，先把備份裡的 `.env` 放回專案，`docker compose up -d postgres`，再把 `master.key` 放回：

~~~powershell
docker compose run --rm --no-deps --user 0 --entrypoint sh -v D:/twstock-backup/daily/2027-01-08:/from:ro api -c "cp /from/master.key /var/lib/twstock/master.key && chown 10001:10001 /var/lib/twstock/master.key && chmod 600 /var/lib/twstock/master.key"
~~~

## 測試

`bash scripts/backup/test.sh <pg_dump --schema-only 的檔案>`：用一次性的容器試備份、空間不足、硬碟不在、
檔案損壞、保留份數、中斷後重啟，以及兩種還原（比對結構、編號與資料列）。
