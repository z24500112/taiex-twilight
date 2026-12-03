"""Cache official full text for trading-status gaps; never infer events from prices."""
import json,re,time,urllib.request,urllib.parse
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]/'reports'
audit=json.loads((ROOT/'20261107-history-audit-before.json').read_text(encoding='utf-8-sig'))
symbols={r['symbol'] for r in audit['gap_ranges'] if r['dataset']=='prices'}
items={}
for label in ['stops','resumptions']:
    data=json.loads((ROOT/f'20261107-tpex-{label}.json').read_text(encoding='utf-8'))['body']
    for row in data['tables'][0]['data']:
        title=row[3].replace(' ','')
        codes=set(re.findall(r'代號[：:]\s*(\d{4})(?!\d)',title))
        if codes&symbols and not re.search('認購|認售|公司債|減資|更名|股東名簿',title):
            items[row[2]]=row
out=ROOT/'20261107-tpex-event-details.json'
saved=json.loads(out.read_text(encoding='utf-8')) if out.exists() else {}
print('full announcements:',len(items),flush=True)
for index,(key,row) in enumerate(items.items(),1):
    if key in saved and 'body' in saved[key]:continue
    url='https://www.tpex.org.tw/www/zh-tw/bulletin/annDetail?'+urllib.parse.urlsplit(row[4]).query
    try:
        with urllib.request.urlopen(url,timeout=35) as response: body=json.load(response)
        if body.get('stat')!='ok' or not body.get('data',{}).get('subject'):raise ValueError('missing official subject')
        saved[key]={'row':row,'body':body,'url':url}
    except Exception as exc:saved[key]={'row':row,'error':str(exc),'url':url}
    out.write_text(json.dumps(saved,ensure_ascii=False,indent=2),encoding='utf-8')
    if index%10==0 or index==len(items):print(index,'/',len(items),flush=True)
    time.sleep(2)
