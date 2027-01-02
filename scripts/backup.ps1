# 手動備份一次，和自動備份放在同一個地方（docs/backup.md）。
param([switch]$Whole)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
$kind = if ($Whole) { 'weekly' } else { 'daily' }
docker compose exec -T backup bash /app/backup.sh $kind
if ($LASTEXITCODE -ne 0) { throw '備份失敗' }
