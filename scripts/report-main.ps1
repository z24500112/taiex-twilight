param([string]$Date, [string]$OutputPath)
$ErrorActionPreference = 'Stop'
if (-not $Date) { $Date = [TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTimeOffset]::UtcNow,'Taipei Standard Time').ToString('yyyy-MM-dd') }
if ($Date -notmatch '^\d{4}-\d{2}-\d{2}$') { throw '日期需為 YYYY-MM-DD' }
[datetime]::ParseExact($Date,'yyyy-MM-dd',[cultureinfo]::InvariantCulture) | Out-Null
$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $projectRoot
if (-not $OutputPath) { $OutputPath = Join-Path $projectRoot 'reports\main-indicators.json' }
$sql = @'
WITH dates AS (
 SELECT date,row_number() OVER(ORDER BY date DESC) AS n FROM (
 SELECT date FROM (SELECT date FROM calendar WHERE is_open AND date<='__DATE__'
 UNION SELECT DISTINCT date FROM prices WHERE date<='__DATE__') d ORDER BY date DESC LIMIT 20) d
), counts AS (
 SELECT i.symbol,i.name,i.market,count(p.date) AS price_days,count(b.date) AS broker_days,count(b.date) FILTER(WHERE b.confirmed_no_trades) AS confirmed_no_trade_days,
 count(p.date) FILTER(WHERE n<=10) AS price10,count(b.date) FILTER(WHERE n<=10) AS broker10,
 sum(p.volume) AS volume20,sum(p.volume) FILTER(WHERE n<=10) AS volume10,
 sum(b.top_buy-b.top_sell)/nullif(sum(p.volume),0)::numeric AS expected20,
 sum(b.top_buy-b.top_sell) FILTER(WHERE n<=10)/nullif(sum(p.volume) FILTER(WHERE n<=10),0)::numeric AS expected10
 FROM instruments i CROSS JOIN dates d
 LEFT JOIN prices p ON p.symbol=i.symbol AND p.date=d.date
 LEFT JOIN effective_broker_daily b ON b.symbol=i.symbol AND b.date=d.date
 WHERE i.kind='stock' AND (i.delisted_on IS NULL OR i.delisted_on>='__DATE__')
 GROUP BY i.symbol,i.name,i.market
), latest AS (
 SELECT DISTINCT ON(symbol) symbol,metrics,created_at FROM signals
 WHERE date='__DATE__' AND profile='finmind' AND rule_id=(SELECT max(id) FROM rules)
 ORDER BY symbol,revision DESC
), status AS (
 SELECT c.*,s.created_at,
 (s.metrics->>'m10')::numeric AS main10,(s.metrics->>'m20')::numeric AS main20,
 price10=10 AND broker10=10 AND volume10>0 AS ready10,
 price_days=20 AND broker_days=20 AND volume20>0 AS ready20,
 CASE WHEN price_days<20 THEN '行情窗口不足或來源缺日'
 WHEN broker_days<20 THEN '主力來源缺日'
 WHEN volume20<=0 THEN '窗口成交量為零'
 WHEN s.metrics->>'m20' IS NULL OR abs((s.metrics->>'m20')::numeric-c.expected20)>0.000000001 THEN '待重算'
 ELSE '已完成' END AS status
 FROM counts c LEFT JOIN latest s USING(symbol)
)
SELECT jsonb_pretty(jsonb_build_object(
 'generated_at',now(),'date','__DATE__','profile','finmind','rule_id',(SELECT max(id) FROM rules),
 'window_from',(SELECT min(date) FROM dates),'window_days',(SELECT count(*) FROM dates),
 'note','僅計普通股；ETF 不適用。僅原始股數、金額及筆數皆為零者推導零主力；缺值不補零，缺日不逕認定為停牌或新掛牌。',
 'summary',jsonb_build_object('stocks',(SELECT count(*) FROM status),
 'ready10',(SELECT count(*) FROM status WHERE ready10),'ready20',(SELECT count(*) FROM status WHERE ready20),
 'main10_current',(SELECT count(*) FROM status WHERE ready10 AND abs(main10-expected10)<0.000000001),
 'main20_current',(SELECT count(*) FROM status WHERE ready20 AND abs(main20-expected20)<0.000000001),
 'pending_dirty_symbols',(SELECT count(*) FROM analysis_refresh)),
 'markets',(SELECT jsonb_agg(t) FROM(SELECT market,count(*) AS stocks,count(*) FILTER(WHERE status='已完成') AS main20_complete FROM status GROUP BY market ORDER BY market)t),
 'jobs',(SELECT jsonb_agg(t) FROM(SELECT id,kind,state,done,total,failed,message,next_run FROM jobs WHERE params->>'purpose' IN ('main-window','auto-analysis') ORDER BY id)t),
 'gaps',(SELECT jsonb_agg(t) FROM(SELECT symbol,name,market,price_days,broker_days,confirmed_no_trade_days,status FROM status WHERE status<>'已完成' ORDER BY market,symbol)t),
 'results',(SELECT jsonb_agg(t) FROM(SELECT symbol,name,market,round(main10*100,2) AS main10_pct,round(main20*100,2) AS main20_pct,status,created_at FROM status ORDER BY symbol)t)
));
'@
$sql = $sql.Replace('__DATE__',$Date)
$result = $sql | docker compose exec -T postgres psql -U twstock -d twstock -At -v ON_ERROR_STOP=1
if ($LASTEXITCODE -ne 0) { throw '產生主力指標報告失敗' }
$content = $result -join [Environment]::NewLine
$report = $content | ConvertFrom-Json
$parent = Split-Path -Parent ([IO.Path]::GetFullPath($OutputPath))
New-Item -ItemType Directory -Path $parent -Force | Out-Null
[IO.File]::WriteAllText([IO.Path]::GetFullPath($OutputPath),$content,[Text.UTF8Encoding]::new($false))
$report.summary | ConvertTo-Json -Compress
Write-Output "報告：$OutputPath"
