"""Read-only comparison of the site's FinMind rows to the filed quarterly statements."""
import argparse
import json
import re
import shutil
import subprocess
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path


root = Path(__file__).resolve().parents[1]
filings = json.loads((root / "internal/httpapi/pine_tsmc_filings.json").read_text(encoding="utf-8"))
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--mops", action="store_true", help="also verify the three issuer announcements against live MOPS")
args = parser.parse_args()

for filing in filings:
    derivation = filing.get("income_derivation")
    if derivation:
        expected = {key: total - derivation["prior_year_to_date"][key]
                    for key, total in derivation["year_to_date"].items()}
        if expected != filing["income_thousands_twd"]:
            raise SystemExit(f"Year-to-date amounts disagree with derived quarter: {filing['period']}")

if args.mops:
    # Four cumulative income-statement lines are disclosed by the issuer.
    # Subtract the previous YTD figure before comparing with the quarterly exhibit.
    fields = {"Revenue": "營業收入", "GrossProfit": "營業毛利", "OperatingIncome": "營業利益", "PreTaxIncome": "稅前淨利"}
    previous = {key: 0 for key in fields}
    for filing in filings:
        if "thousands_twd" not in filing:
            continue
        published = datetime.fromisoformat(filing["published_at"])
        period = date.fromisoformat(filing["period"])
        roc_date = f"{published.year - 1911:03d}/{published.month:02d}/{published.day:02d}"
        params = {"marketKind": "sii", "companyId": filing["symbol"], "enterDate": roc_date.replace("/", ""),
                  "serialNumber": filing["mops_serial"]}
        command = """[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$response = Invoke-RestMethod -ErrorAction Stop -TimeoutSec 30 -Method Post -ContentType application/json -Body ([Console]::In.ReadToEnd()) -Uri 'https://mops.twse.com.tw/mops/api/t05st01_detail'
$response | ConvertTo-Json -Depth 10 -Compress"""
        response = subprocess.run([shutil.which("pwsh") or "powershell", "-NoProfile", "-Command", command],
                                  input=json.dumps(params), capture_output=True, encoding="utf-8", check=True)
        result = json.loads(response.stdout)["result"]
        row, = result["data"]
        if (result["companyId"], row[0], row[1], row[2]) != (filing["symbol"], filing["mops_serial"], roc_date, published.strftime("%H:%M:%S")):
            raise SystemExit(f"MOPS identity or publication time mismatch: {filing['period']}")
        roc_year = period.year - 1911
        if f"{roc_year}/01/01~{roc_year}/{period.month:02d}/{period.day:02d}" not in row[9]:
            raise SystemExit(f"MOPS reporting period mismatch: {filing['period']}")
        quarter = {}
        for key, label in fields.items():
            matches = re.findall(r"^\d+\.1月1日累計至本期止" + label + r"[^:\n]*\(仟元\):([\d,]+)$", row[9], re.MULTILINE)
            if len(matches) != 1:
                raise SystemExit(f"MOPS line missing or ambiguous: {filing['period']} {key}")
            ytd = int(matches[0].replace(",", ""))
            quarter[key] = ytd - previous[key]
            previous[key] = ytd
        quarter["TotalNonoperatingIncomeAndExpense"] = quarter["PreTaxIncome"] - quarter["OperatingIncome"]
        if quarter != filing["thousands_twd"]:
            raise SystemExit(f"MOPS differs from SEC quarterly exhibit: {filing['period']} {quarter}")
        print(f"MOPS {filing['period']}: all 5 amounts and announcement {filing['published_at']} match")

query = """
BEGIN READ ONLY;
SELECT json_agg(json_build_object(
  'dataset', r.dataset, 'period', r.date, 'data', r.payload, 'published', EXISTS (
    SELECT 1 FROM research_publications p
    WHERE (p.dataset,p.symbol,p.period,p.record_key,p.revision)=(r.dataset,r.symbol,r.date,r.record_key,r.revision)
      AND p.source_url<>'' AND p.available_at>=p.published_at AND p.available_at<=now()
  )
) ORDER BY r.date,r.record_key)
FROM dataset_records r WHERE r.dataset IN (
  'TaiwanStockFinancialStatements','TaiwanStockBalanceSheet','TaiwanStockCashFlowsStatement'
) AND r.symbol='2330';
ROLLBACK;
"""
process = subprocess.run(
    ["docker", "compose", "exec", "-T", "postgres", "psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-U", "twstock", "-d", "twstock"],
    cwd=root, input=query, capture_output=True, encoding="utf-8",
)
if process.returncode:
    raise SystemExit(process.stderr)
rows = json.loads(process.stdout, parse_float=Decimal) or []
print(f"FinMind quarterly records: {len(rows)}; distinct periods: {len({r['period'] for r in rows})}; "
      f"matching publication revisions: {sum(r['published'] for r in rows)}")
missing = 0
filing_components = {
    "RightOfUseAssets": "PropertyPlantAndEquipment",
    "ShareOfProfitsOfAssociates": "PreTaxIncome",
}
for filing in filings:
    for dataset, amounts, available in [
        ("TaiwanStockFinancialStatements", filing.get("thousands_twd", {}), "published_at"),
        ("TaiwanStockFinancialStatements", filing.get("income_thousands_twd", {}), "accepted_et"),
        ("TaiwanStockBalanceSheet", filing.get("balance_thousands_twd", {}), "accepted_et"),
        ("TaiwanStockCashFlowsStatement", filing.get("cash_flow", {}).get("thousands_twd", {}), "accepted_et"),
    ]:
        for key, thousands in amounts.items():
            if key in filing_components:
                # The supplemental line comes from the filing used to audit
                # the corresponding FinMind amount below.
                if filing_components[key] not in amounts:
                    raise SystemExit(f"No filed base amount for {key} on {filing['period']}")
                continue
            amount = thousands * 1000
            matches = [r for r in rows if r["dataset"] == dataset and r["period"] == filing["period"]
                       and r["data"].get("date") == filing["period"] and r["data"].get("stock_id") == filing["symbol"]
                       and r["data"].get("type") == key and r["data"].get("value") == amount]
            print(f"{filing['period']} {key:34s} {amount:15d} TWD | "
                  f"{len(matches)} exact match(es) | available by {filing[available]}")
            if not matches:
                missing += 1
if missing:
    raise SystemExit(f"{missing} filed amount(s) have no matching site record")
