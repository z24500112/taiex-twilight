"""Cross-check saved trading days against TWSE's monthly TAIEX history."""
import datetime as dt
import json
import time
from pathlib import Path
import requests

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'reports'
START, END = '2021-11-07', '2026-11-06'
session = requests.Session()
records, errors, dates = [], [], set()
for year in range(2021, 2027):
    for month in range(1, 13):
        key = f'{year}{month:02d}'
        if not '202111' <= key <= '202611':
            continue
        path = OUT / f'20261107-twse-calendar-{key}.json'
        url = f'https://www.twse.com.tw/indicesReport/MI_5MINS_HIST?date={key}01&response=json'
        try:
            if path.exists():
                record = json.loads(path.read_text(encoding='utf-8'))
            else:
                response = session.get(url, timeout=35)
                response.raise_for_status()
                body = response.json()
                if body.get('stat') != 'OK' or not body.get('data'):
                    raise ValueError('Official month returned no data: ' + str(body.get('stat')))
                record = {'url': url, 'fetched_at': dt.datetime.now(dt.timezone.utc).isoformat(), 'body': body}
                path.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding='utf-8')
                time.sleep(2)
            for row in record['body']['data']:
                y, m, d = map(int, row[0].split('/'))
                date = dt.date(y + 1911, m, d).isoformat()
                if START <= date <= END:
                    dates.add(date)
            records.append(key)
            print(f'{key}: {len(record["body"]["data"])} dates', flush=True)
        except Exception as exc:
            errors.append({'month': key, 'url': url, 'error': str(exc)})
            print(f'{key}: {exc}', flush=True)
saved = json.loads((OUT / '20261107-saved-calendar.json').read_text(encoding='utf-8-sig'))
local = set(saved)
summary = {'start': START, 'end': END, 'months_checked': len(records), 'errors': errors,
           'official_open_dates': len(dates), 'saved_open_dates': len(local),
           'missing_in_saved_calendar': sorted(dates - local),
           'saved_without_index_evidence': sorted(local - dates)}
(OUT / '20261107-independent-calendar-audit.json').write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding='utf-8')
print(json.dumps(summary, ensure_ascii=True), flush=True)
