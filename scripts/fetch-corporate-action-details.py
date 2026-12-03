"""Cache complete official split/par-value notices for unresolved price gaps."""
import json,re,time,urllib.request,urllib.parse
from pathlib import Path

root=Path(__file__).resolve().parents[1]/'reports'
audit=json.loads((root/'20261107-history-audit-interim.json').read_text(encoding='utf-8-sig'))
symbols={r['symbol'] for r in audit['gap_ranges'] if r['dataset']=='prices' and r['reason'] not in ('confirmed_suspension','termination_boundary')}
items={}
for market,kind in [('twse','parvalue'),('twse','splits'),('tpex','parvalue')]:
    body=json.loads((root/f'20261107-{market}-{kind}-announcements.json').read_text(encoding='utf-8'))['body']
    rows=body['data'] if market=='twse' else body['tables'][0]['data']
    for row in rows:
        title=row[3]
        codes=set(re.findall(r'代[號碼][：:]\s*(\d{4,6}[A-Z]?)(?!\d)',title))
        if not codes&symbols or re.search('認購|認售',title):continue
        if market=='tpex' and not re.search('變更.*面額|面額.*變更',title):continue
        key=market+':'+(row[4] if market=='twse' else row[2])
        url=('https://www.twse.com.tw/rwd/zh/announcement/announcement_detail?id='+row[4]+'&response=json') if market=='twse' else ('https://www.tpex.org.tw/www/zh-tw/bulletin/annDetail?'+urllib.parse.urlsplit(row[4]).query)
        items[key]={'market':market,'row':row,'url':url}
path=root/'20261107-corporate-action-details.json'
saved=json.loads(path.read_text(encoding='utf-8')) if path.exists() else {}
print('Full corporate-action announcements:',len(items),flush=True)
for index,(key,item) in enumerate(items.items(),1):
    if key in saved and 'body' in saved[key]:continue
    try:
        with urllib.request.urlopen(item['url'],timeout=35) as r:body=json.load(r)
        if body.get('stat')!='ok':raise ValueError('official response status not ok')
        saved[key]=item|{'body':body}
    except Exception as exc:saved[key]=item|{'error':str(exc)}
    path.write_text(json.dumps(saved,ensure_ascii=False,indent=2),encoding='utf-8')
    if index%10==0 or index==len(items):print(index,'/',len(items),flush=True)
    time.sleep(2)
