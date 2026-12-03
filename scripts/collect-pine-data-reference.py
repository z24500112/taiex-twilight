"""Collect identifiers and allowed periods from TradingView's public Pine manuals."""

import json
import gzip
import re
from html.parser import HTMLParser
from pathlib import Path
from urllib.request import Request, urlopen


class Tables(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tables = []
        self.code = []
        self.code_depth = 0
        self.table = self.row = self.cell = None

    def handle_starttag(self, tag, attrs):
        if tag in ('code','pre'):
            if not self.code_depth:
                self.code.append('\n')
            self.code_depth += 1
        if tag == 'table':
            self.table = []
            self.tables.append(self.table)
        elif tag == 'tr' and self.table is not None:
            self.row = []
            self.table.append(self.row)
        elif tag in ('td', 'th') and self.row is not None:
            self.cell = []
        elif tag == 'br' and self.cell is not None:
            self.cell.append(' ')

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)
        if self.code_depth:
            self.code.append(data)

    def handle_endtag(self, tag):
        if tag in ('code','pre'):
            self.code_depth = max(0,self.code_depth-1)
        if tag in ('td', 'th') and self.cell is not None:
            self.row.append(' '.join(''.join(self.cell).split()))
            self.cell = None
        elif tag == 'tr':
            self.row = None
        elif tag == 'table':
            self.table = None


def collect(url, financial_only=False):
    request = Request(url, headers={'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'en'})
    parser = Tables()
    with urlopen(request, timeout=45) as response:
        body=response.read()
        if body.startswith(b'\x1f\x8b'):
            body=gzip.decompress(body)
        parser.feed(body.decode('utf-8'))
    financial, regions, fields = {}, [], []
    for header, *rows in (table for table in parser.tables if table):
        if header[-2:] in (['period', 'financial_id'], ['Available periods', 'fin_id']):
            for _, periods, field in rows:
                options = [period.strip() for period in periods.split(',')]
                allowed_periods={'FQ','FH','FY','TTM','D'} if financial_only else {'FQ','FH','FY','TTM'}
                if not re.fullmatch(r'[A-Z][A-Z0-9_]+', field) or not set(options) <= allowed_periods:
                    raise ValueError(f'Unrecognized financial row on {url}: {field} {periods}')
                if field in financial and financial[field] != options:
                    raise ValueError(f'Conflicting financial periods for {field}')
                financial[field] = options
        elif header[0] in ('country_code', 'field'):
            target = regions if header[0] == 'country_code' else fields
            target.extend(row[0] for row in rows)
    if len(financial)<200 or (not financial_only and (len(regions)<150 or len(fields)<250)):
        raise ValueError('Incomplete public data tables: '+url)
    examples = sorted(set(re.findall(r'''request\.financial\s*\(\s*[^,()\n]+,\s*["']([A-Z][A-Z0-9_]+)["']\s*,\s*["'](FQ|FH|FY|TTM)["']''',
                                     ''.join(parser.code))))
    result={'source':url,'financial':dict(sorted(financial.items())),
            'examples':[[field,period] for field,period in examples if period not in financial.get(field,[])]}
    if financial_only:
        return result
    if any(not re.fullmatch(r'[A-Z]{2}', region) for region in regions):
        raise ValueError('Unrecognized economic region')
    if any(not re.fullmatch(r'[A-Z][A-Z0-9]+', field) for field in fields):
        raise ValueError('Unrecognized economic field')
    result['economic']={'regions':sorted(set(regions)), 'fields':sorted(set(fields))}
    return result


def write_api_catalog(root, result):
    """Accept the union of documented identifiers, including literal examples."""
    manuals = list(result['versions'].values())
    financial = {}
    for reference in [*manuals, result['financialHelp']]:
        for field, periods in reference['financial'].items():
            financial.setdefault(field, set()).update(periods)
        for field, period in reference['examples']:
            financial.setdefault(field, set()).add(period)
    catalog = {
        'financial': {field: sorted(periods) for field, periods in sorted(financial.items())},
        'economic': {key: sorted(set().union(*(m['economic'][key] for m in manuals)))
                     for key in ('regions', 'fields')},
    }
    (root/'internal/httpapi/pine_catalog.json').write_text(
        json.dumps(catalog, separators=(',', ':'))+'\n', encoding='utf-8')


def main():
    root = Path(__file__).resolve().parents[1]
    base = 'https://www.tradingview.com/pine-script-docs/'
    manuals = {v:collect(base+folder+'concepts/other-timeframes-and-data/')
               for v,folder in [('5','v5/'), ('6','')]}
    # Keep the source mapping in sync with the handler that actually reads it.
    handler = (root/'internal/httpapi/pine_events.go').read_text(encoding='utf-8')
    mapping = re.search(r'var pineQuarterlyMetrics = map\[string\]pineMetric\{(.*?)\n\}',handler,re.S)
    if not mapping:
        raise ValueError('Quarterly source map is missing')
    builtin = {field:[dataset, key] for field,dataset,key in re.findall(
        r'"([A-Z0-9_]+)":\s*\{"([^"]+)",\s*"([^"]+)"\}', mapping[1])}
    if not builtin or any('FQ' not in manuals['6']['financial'].get(field,[]) for field in builtin):
        raise ValueError('A built-in quarterly source lacks an official FQ field')
    help_center=collect('https://www.tradingview.com/support/solutions/43000564727-what-financial-data-is-available-in-pine/',financial_only=True)
    result = {'versions':manuals, 'financialHelp':help_center, 'builtinFQ':dict(sorted(builtin.items()))}
    write_api_catalog(root, result)
    (root/'web/pine-data-reference.json').write_text(json.dumps(result,indent=2)+'\n',encoding='utf-8')
    for version,v in manuals.items():
        print(f"v{version}: {len(v['financial'])} financial IDs, {sum(map(len,v['financial'].values()))} field/period pairs, "
              f"{len(v['economic']['fields'])} economic fields, {len(v['economic']['regions'])} regions")
    print(f'{len(builtin)} built-in quarterly mappings')
    print(f"Help Center: {len(help_center['financial'])} financial IDs, "
          f"{sum(map(len,help_center['financial'].values()))} field/period pairs, {len(help_center['examples'])} extra example(s)")


if __name__ == '__main__':
    main()
