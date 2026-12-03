param([Parameter(Mandatory=$true)][string]$BackupPath,[switch]$ReplaceExisting)
$ErrorActionPreference = 'Stop'
if (-not $ReplaceExisting) { throw '還原會覆寫此專案資料庫。確認已有備份後，明確指定 -ReplaceExisting。' }
$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $projectRoot
$resolvedBackup = (Resolve-Path -LiteralPath $BackupPath).Path
foreach ($name in @('database.dump','master.key','.env')) {
    if (-not (Test-Path -LiteralPath (Join-Path $resolvedBackup $name))) { throw "缺少備份檔：$name" }
}
docker compose stop api worker
if ($LASTEXITCODE -ne 0) { throw '停止服務失敗' }
docker compose cp (Join-Path $resolvedBackup 'database.dump') 'postgres:/tmp/twstock-restore.dump'
if ($LASTEXITCODE -ne 0) { throw '複製備份失敗' }
docker compose exec -T postgres pg_restore -U twstock -d twstock --clean --if-exists --no-owner --exit-on-error /tmp/twstock-restore.dump
if ($LASTEXITCODE -ne 0) { throw '資料庫還原失敗；服務維持停止，請檢查錯誤' }
docker compose cp (Join-Path $resolvedBackup 'master.key') 'api:/var/lib/twstock/master.key'
if ($LASTEXITCODE -ne 0) { throw '主密鑰還原失敗' }
docker compose run --rm --no-deps --user 0 --entrypoint chown api 10001:10001 /var/lib/twstock/master.key
if ($LASTEXITCODE -ne 0) { throw '主密鑰權限設定失敗' }
# Keep the destination's existing .env database credentials. A new-machine restore first uses the backed-up .env when creating the database.
docker compose up -d api worker
if ($LASTEXITCODE -ne 0) { throw '重新啟動服務失敗' }
Write-Output '還原完成：http://localhost:8080'

