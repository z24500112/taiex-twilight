"""Read public official schema documentation for translation review (no API keys)."""
import urllib.request, json, re
from bs4 import BeautifulSoup
from pathlib import Path
out = {}
for section in ['Chip', 'Fundamental', 'Technical', 'Others']:
    html = urllib.request.urlopen('https://finmind.github.io/tutor/TaiwanMarket/' + section + '/', timeout=30).read()
    article = BeautifulSoup(html, 'html.parser').select_one('.md-content')
    current = ''
    for el in article.find_all(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'table']):
        txt = el.get_text()
        if el.name in ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']:
            m = re.search(r'Taiwan\w+', txt)
            if m:
                current = m[0]
        elif current:
            out.setdefault(current, []).append(txt)
Path('reports/official-dataset-definitions.json').write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding='utf8')
print('Read official documentation sections:', len(out))
