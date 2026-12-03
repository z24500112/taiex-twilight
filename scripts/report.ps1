param([string]$OutputPath)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $projectRoot
if (-not $OutputPath) { $OutputPath = Join-Path $projectRoot 'reports\initial-import.json' }
$parent = Split-Path -Parent $OutputPath
New-Item -ItemType Directory -Path $parent -Force | Out-Null
$sql = @'
SELECT jsonb_pretty(jsonb_build_object(
 'generated_at',now(),'timezone','Asia/Taipei',
 'note','進度快照；首次五年匯入尚未完成時，不代表全市場歷史已齊全。主力與擴充資料依實際權限下載，來源無資料保留缺口。',
 'counts',jsonb_build_object(
  'instruments',(SELECT count(*) FROM instruments),
  'price_rows',(SELECT count(*) FROM prices),
  'institutional_rows',(SELECT count(*) FROM institutional),
  'share_rows',(SELECT count(*) FROM shares),
  'broker_rows',(SELECT count(*) FROM broker_daily),
  'imported_metric_rows',(SELECT count(*) FROM imported_metrics),
  'signal_rows',(SELECT count(*) FROM signals),
  'first_price_date',(SELECT min(date) FROM prices),
  'latest_price_date',(SELECT max(date) FROM prices)),
 'sponsor',(SELECT jsonb_build_object('verified',sponsor_verified,'realtime_enabled',realtime_enabled,'requests_per_hour',requests_per_hour,'official_limit',official_limit,'last_test',last_test,'capabilities',capabilities) FROM providers WHERE id='finmind'),
 'expanded_datasets',(SELECT COALESCE(jsonb_agg(t),'[]') FROM (SELECT dataset,count(*) AS rows,count(DISTINCT symbol) AS symbols,min(date) AS first_date,max(date) AS last_date FROM dataset_records GROUP BY dataset ORDER BY dataset)t),
 'realtime',jsonb_build_object('quotes',(SELECT count(*) FROM realtime_quotes),'latest_quote_date',(SELECT max(trading_date) FROM realtime_quotes),'official_minutes',(SELECT count(*) FROM official_minutes),'sampled_minutes',(SELECT count(*) FROM sampled_minutes),'collector',(SELECT value FROM realtime_state WHERE id='collector')),
 'markets',(SELECT COALESCE(jsonb_agg(t),'[]') FROM(SELECT market,kind,count(*) FROM instruments GROUP BY market,kind ORDER BY market,kind)t),
 'jobs',(SELECT COALESCE(jsonb_agg(t),'[]') FROM(SELECT id,kind,state,params,checkpoint,total,done,failed,message,report,created_at,updated_at FROM jobs ORDER BY id)t),
 'coverage',(SELECT COALESCE(jsonb_agg(t),'[]') FROM(SELECT source,dataset,status,count(*) AS intervals,sum(rows) AS source_rows FROM coverage GROUP BY source,dataset,status ORDER BY source,dataset,status)t),
 'errors',(SELECT COALESCE(jsonb_agg(t),'[]') FROM(SELECT symbol,dataset,start_date,end_date,source,status,message FROM coverage WHERE status IN('failed','unavailable','no_data') ORDER BY symbol,dataset LIMIT 1000)t)
));
'@
$result = $sql | docker compose exec -T postgres psql -U twstock -d twstock -At -v ON_ERROR_STOP=1
if ($LASTEXITCODE -ne 0) { throw '產生報告失敗' }
$content = $result -join [Environment]::NewLine
$content | ConvertFrom-Json | Out-Null
[IO.File]::WriteAllText([IO.Path]::GetFullPath($OutputPath), $content, [Text.UTF8Encoding]::new($false))
Write-Output "報告已儲存：$OutputPath"

