param([switch]$Apply)
$ErrorActionPreference='Stop'
Set-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
$audit=Get-Content reports/main-gap-audit-before.json -Raw | ConvertFrom-Json
$terminationMatches=Get-Content reports/esb-termination-matches.json -Raw | ConvertFrom-Json
$companies=Get-Content reports/mopsfin_t187ap03_R.json -Raw | ConvertFrom-Json
$proofs=@()
foreach($item in $terminationMatches){
 $candidates=@($item.announcements | Where-Object { $_[3] -match $item.symbol -and $_[3] -match '自(\d{3})年(\d{1,2})月(\d{1,2})日起.*終止與' })
 if($candidates.Count -ne 1){throw "Cannot uniquely confirm termination: $($item.symbol)"}
 $row=$candidates[0]
 $m=[regex]::Match($row[3],'自(\d{3})年(\d{1,2})月(\d{1,2})日起')
 $date=[datetime]::new(1911+[int]$m.Groups[1].Value,[int]$m.Groups[2].Value,[int]$m.Groups[3].Value).ToString('yyyy-MM-dd')
 $url=[uri]::new([uri]'https://www.tpex.org.tw/zh-tw/announce/market/announce.html',[string]$row[4]).AbsoluteUri
 $proofs+=@{symbol=$item.symbol;date=$date;event='delisting';title=$row[3];url=$url;source='tpex'}
}
foreach($item in $audit | Where-Object {$_.first_price -ge '2026-10-05'}){
 $company=@($companies | Where-Object SecuritiesCompanyCode -eq $item.symbol)
 if($company.Count -ne 1){throw "Cannot confirm listing: $($item.symbol)"}
 $date=[datetime]::ParseExact($company[0].DateOfListing,'yyyyMMdd',[cultureinfo]::InvariantCulture).ToString('yyyy-MM-dd')
 $proofs+=@{symbol=$item.symbol;date=$date;event='listing';title="$($item.name) 登錄興櫃";url='https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_R';source='tpex'}
}
foreach($p in $proofs){if($p.symbol -notmatch '^\d{4}$'){throw 'Invalid symbol'}}
$proofs | ConvertTo-Json -Depth 8 | Set-Content reports/main-lifecycle-evidence.json -Encoding utf8
if(-not $Apply){$proofs | Group-Object event | Select-Object Name,Count; return}
$literal=($proofs | ConvertTo-Json -Depth 8 -Compress).Replace("'","''")
$sql=@"
BEGIN;
CREATE TEMP TABLE evidence AS SELECT * FROM jsonb_to_recordset('$literal'::jsonb)
 AS e(symbol text,date date,event text,title text,url text,source text);
UPDATE instruments i SET delisted_on=e.date,updated_at=now() FROM evidence e
 WHERE e.symbol=i.symbol AND e.event='delisting' AND i.delisted_on IS DISTINCT FROM e.date
 AND NOT EXISTS(SELECT 1 FROM prices p WHERE p.symbol=i.symbol AND p.date>e.date AND p.volume>0);
UPDATE instruments i SET listed_on=e.date,updated_at=now() FROM evidence e
 WHERE e.symbol=i.symbol AND e.event='listing' AND i.listed_on IS NULL
 AND NOT EXISTS(SELECT 1 FROM prices p WHERE p.symbol=i.symbol AND p.date<e.date);
INSERT INTO raw_data(source,dataset,symbol,date,payload,revision)
 SELECT source,event,symbol,date,to_jsonb(e),nextval('data_revision_seq') FROM evidence e
 ON CONFLICT(source,dataset,symbol,date) DO NOTHING;
COMMIT;
"@
$sql | docker compose exec -T postgres psql -U twstock -d twstock -v ON_ERROR_STOP=1
if($LASTEXITCODE -ne 0){throw 'Failed to save lifecycle evidence'}
