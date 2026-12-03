"""Cache full official corporate-action announcements for unexplained price gaps."""
import json
import time
import urllib.request
import urllib.parse
from pathlib import Path

root = Path(__file__).resolve().parents[1] / 'reports'
items = json.loads((root / '20261107-emerging-corporate-candidates.json').read_text(encoding='utf-8'))
path = root / '20261107-emerging-corporate-details.json'
saved = json.loads(path.read_text(encoding='utf-8')) if path.exists() else {}
for row in items:
    if row[2] in saved and 'body' in saved[row[2]]:
        continue
    url = 'https://www.tpex.org.tw/www/zh-tw/bulletin/annDetail?' + urllib.parse.urlsplit(row[4]).query
    try:
        with urllib.request.urlopen(url, timeout=30) as response:
            body = json.load(response)
        if body.get('stat') != 'ok' or not body.get('data', {}).get('subject'):
            raise ValueError('No official announcement')
        saved[row[2]] = {'url': url, 'row': row, 'body': body}
    except Exception as exc:
        saved[row[2]] = {'url': url, 'row': row, 'error': str(exc)}
    path.write_text(json.dumps(saved, ensure_ascii=False, indent=2), encoding='utf-8')
    time.sleep(2)
print('Saved', len(saved), 'announcements')
