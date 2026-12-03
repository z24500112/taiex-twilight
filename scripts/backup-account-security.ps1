param([string]$FullBackup = 'backups/20261107-171303/database.dump')
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $projectRoot
if (-not (Test-Path -LiteralPath $FullBackup)) { throw '缺少完整備份基礎，請先執行 scripts/backup.ps1' }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupDir = Join-Path $projectRoot "backups\$stamp-password-recovery"
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
$tables = @('users','sessions','password_resets','member_audit','mail_settings','schema_migrations','email_challenges','email_changes','otp_challenges','otp_failures','otp_recovery_codes','otp_resets')
$tableArgs = @()
foreach ($table in $tables) { $tableArgs += @('--table', "public.$table") }
$remoteDump = "/tmp/twstock-account-$stamp.dump"
docker compose exec -T postgres pg_dump -U twstock -d twstock -Fc -f $remoteDump @tableArgs
if ($LASTEXITCODE -ne 0) { throw '會員資料備份失敗' }
$inventory = docker compose exec -T postgres pg_restore --list $remoteDump
if ($LASTEXITCODE -ne 0) { throw '會員備份檔無法讀取' }
docker compose cp "postgres:$remoteDump" (Join-Path $backupDir 'account-security.dump')
if ($LASTEXITCODE -ne 0) { throw '複製會員備份失敗' }
docker compose cp 'api:/var/lib/twstock/master.key' (Join-Path $backupDir 'master.key')
if ($LASTEXITCODE -ne 0) { throw '複製主密鑰失敗' }
Copy-Item -LiteralPath '.env' -Destination (Join-Path $backupDir '.env')
$apiContainer = docker compose ps -q api
$previousImage = docker inspect --format '{{.Image}}' $apiContainer
$manifest = @{created_at=(Get-Date).ToString('o');scope='密碼重設升級前的會員認證資料、郵件設定、主密鑰及環境設定';tables=$tables;full_database_backup=$FullBackup;previous_api_image=$previousImage;includes=@('account-security.dump','master.key','.env')} | ConvertTo-Json -Depth 5
[IO.File]::WriteAllText((Join-Path $backupDir 'manifest.json'), $manifest, [Text.UTF8Encoding]::new($false))
[IO.File]::WriteAllLines((Join-Path $backupDir 'archive-list.txt'), [string[]]$inventory, [Text.UTF8Encoding]::new($false))
Write-Output "備份已完成並驗證可讀：$backupDir"
