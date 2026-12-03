param([switch]$WaitForRepairs)
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)

function Get-RepairState {
    $query = @'
SELECT jsonb_build_object('at',now(),'pending_analysis',(SELECT count(*) FROM analysis_refresh),
'pending_quality',(SELECT count(*) FROM quality_refresh),
'jobs',(SELECT jsonb_agg(t) FROM(SELECT id,state,done,total,failed,message FROM jobs
WHERE id>=3425 AND state<>'completed' ORDER BY id)t),
'failed_items',(SELECT count(*) FROM job_items WHERE job_id>=3425 AND state IN('failed','unavailable')));
'@
    $json = $query | docker compose exec -T postgres psql -U twstock -d twstock -Atq -v ON_ERROR_STOP=1
    if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect repair status' }
    return ($json | ConvertFrom-Json)
}
if ($WaitForRepairs) {
    do {
        $state = Get-RepairState
        $state | ConvertTo-Json -Depth 6 -Compress | Write-Output
        if ($state.failed_items -gt 0) { throw 'Repair contains failed or unavailable requests; review before finalizing' }
        $pending = @($state.jobs | Where-Object { $null -ne $_ }).Count + $state.pending_analysis + $state.pending_quality
        if ($pending -gt 0) { Start-Sleep -Seconds 45 }
    } while ($pending -gt 0)
    Start-Sleep -Seconds 15
}
$state = Get-RepairState
if (@($state.jobs | Where-Object { $null -ne $_ }).Count -gt 0 -or $state.pending_analysis -gt 0 -or $state.pending_quality -gt 0) {
    throw 'Repairs or automatic recalculation are still pending'
}

function Save-Audit([string]$Script, [string]$Destination, [string[]]$Variables = @()) {
    Write-Output "Capturing $Destination"
    $result = Get-Content -Raw -LiteralPath $Script | docker compose exec -T postgres psql -U twstock -d twstock -Atq -v ON_ERROR_STOP=1 @Variables
    if ($LASTEXITCODE -ne 0) { throw "Audit failed: $Script" }
    $null = ($result | ConvertFrom-Json)
    $result | Set-Content -Encoding utf8 -LiteralPath $Destination
}
Save-Audit 'scripts/audit-history.sql' 'reports/20261107-history-audit-after.json' @('-v','audit_start=2021-11-07','-v','audit_end=2026-11-06')
Save-Audit 'scripts/audit-period-coverage.sql' 'reports/20261107-period-coverage-audit.json'
Save-Audit 'scripts/audit-supplementary-coverage.sql' 'reports/20261107-supplementary-coverage-audit.json'
Save-Audit 'scripts/audit-price-validity.sql' 'reports/20261107-price-validity-audit.json'
Save-Audit 'reports/20261107-capture-holding-gap-result.sql' 'reports/20261107-holding-gap-result.json'
Save-Audit 'scripts/capture-history-repair-summary.sql' 'reports/20261107-history-repair-summary.json'
$inventoryQuery = @'
SET statement_timeout='8min';
SELECT jsonb_agg(t) FROM(SELECT dataset,count(*) rows,count(DISTINCT symbol) symbols,
count(DISTINCT date) dates,min(date) earliest,max(date) latest FROM dataset_records GROUP BY dataset ORDER BY dataset)t;
'@
$inventory = $inventoryQuery | docker compose exec -T postgres psql -U twstock -d twstock -Atq -v ON_ERROR_STOP=1
if ($LASTEXITCODE -ne 0) { throw 'Inventory failed' }
$null = ($inventory | ConvertFrom-Json)
$inventory | Set-Content -Encoding utf8 reports/20261107-dataset-inventory-after.json
python scripts/report-history.py
if ($LASTEXITCODE -ne 0) { throw 'Report generation failed' }
Write-Output 'Final audit and report generated.'
