$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $projectRoot
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupDir = Join-Path $projectRoot "backups\$stamp"
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
$remoteDump = "/tmp/twstock-$stamp.dump"
docker compose exec -T postgres pg_dump -U twstock -d twstock -Fc -f $remoteDump
if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL 備份失敗' }
docker compose cp "postgres:$remoteDump" (Join-Path $backupDir 'database.dump')
if ($LASTEXITCODE -ne 0) { throw '複製資料庫備份失敗' }
docker compose cp 'api:/var/lib/twstock/master.key' (Join-Path $backupDir 'master.key')
if ($LASTEXITCODE -ne 0) { throw '複製主密鑰失敗' }
Copy-Item -LiteralPath (Join-Path $projectRoot '.env') -Destination (Join-Path $backupDir '.env')
$manifest = @{created_at=(Get-Date).ToUniversalTime().ToString('o');database='twstock';includes=@('database.dump','master.key','.env')} | ConvertTo-Json
[IO.File]::WriteAllText((Join-Path $backupDir 'manifest.json'), $manifest, [Text.UTF8Encoding]::new($false))
Write-Output "備份完成：$backupDir（包含主密鑰，請私人保存）"

