$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $projectRoot
$envFile = Join-Path $projectRoot '.env'
if (-not (Test-Path -LiteralPath $envFile)) {
    $randomBytes = New-Object byte[] 32
    $generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $generator.GetBytes($randomBytes)
    $generator.Dispose()
    $password = [BitConverter]::ToString($randomBytes).Replace('-', '').ToLowerInvariant()
    $content = "POSTGRES_PASSWORD=$password" + [Environment]::NewLine + "APP_PORT=8080" + [Environment]::NewLine + "AUTO_IMPORT=true" + [Environment]::NewLine
    [IO.File]::WriteAllText($envFile, $content, [Text.UTF8Encoding]::new($false))
}
docker compose up -d --build
if ($LASTEXITCODE -ne 0) { throw 'Docker Compose 啟動失敗' }
Write-Output '網站：http://localhost:8080'
Write-Output '首次開啟請建立管理者。背景 worker 將開始五年歷史匯入，可在資料中心查看進度。'

