import { useMemo, useState } from 'react'
import { pineTemplateGroups, pineTemplatePlaces, pineTemplates, type PineTemplate, type PineTemplateGroup } from '../pine-templates'
import { pineTemplateSource } from '../pine-template-sources'

/** 指標範本: ready indicators in plain words, put on the chart with one click
 *  or copied into the member's own scripts to be changed. */
export function PineTemplates({ query, busy, ready, onApply, onCopy }: {
  query: string
  busy: boolean
  /** The chart has its candles and no script is running. */
  ready: boolean
  onApply: (template: PineTemplate, source: string) => void
  onCopy: (template: PineTemplate, source: string) => void
}) {
  const [group, setGroup] = useState<PineTemplateGroup | ''>('')
  const [viewing, setViewing] = useState('')
  const words = query.trim().toLowerCase()
  const found = useMemo(() => pineTemplates.filter(t => !words || (t.name + (t.own ? ' 本站獨有 ' : ' ') + t.what + ' ' + t.how).toLowerCase().includes(words)), [words])
  const shown = found.filter(t => !group || t.group === group).sort((a, b) => Number(!!b.starter) - Number(!!a.starter))
  return <fieldset className="pine-library-list" aria-label="指標範本" disabled={busy}>
    <p className="pine-library-note">不用會寫程式，選一個按「套用到圖表」就會畫在 K 線圖上，可以同時套用好幾個。期數等設定之後都能在圖表下方的「調整參數」修改。標「本站獨有」的是本站自己設計、TradingView 沒有內建的範本。</p>
    <div className="pine-template-groups" role="group" aria-label="範本分類">
      {[{ id: '' as const, label: '全部' }, ...pineTemplateGroups].map(g => <button key={g.id} type="button" aria-pressed={group === g.id}
        className={group === g.id ? 'active' : ''} onClick={() => setGroup(g.id)}>{g.label}<small>{g.id ? found.filter(t => t.group === g.id).length : found.length}</small></button>)}
    </div>
    {!shown.length && <p className="pine-library-empty">{words ? `這個分類沒有符合「${query.trim()}」的範本。` : '這個分類還沒有範本。'}</p>}
    {shown.length > 0 && <ul className="pine-template-list">{shown.map(t => {
      const source = pineTemplateSource(t.id)
      return <li key={t.id} data-template={t.id}>
        <div className="pine-template-head"><b>{t.name}</b>{t.own && <span className="badge pine-template-own">本站獨有</span>}{t.starter && <span className="badge completed">新手推薦</span>}<small>{pineTemplatePlaces[t.place]}</small></div>
        <p>{t.what}</p>
        <p><strong>怎麼看：</strong>{t.how}</p>
        <div className="pine-template-actions">
          <button type="button" className="primary" disabled={!ready} aria-label={'套用 ' + t.name + ' 到圖表'} onClick={() => onApply(t, source)}>套用到圖表</button>
          <button type="button" aria-label={'複製 ' + t.name + ' 到我的腳本庫'} onClick={() => onCopy(t, source)}>複製到我的腳本</button>
          <button type="button" aria-expanded={viewing === t.id} aria-label={'檢視 ' + t.name + ' 的原始碼'} onClick={() => setViewing(viewing === t.id ? '' : t.id)}>{viewing === t.id ? '收合原始碼' : '檢視原始碼'}</button>
        </div>
        {viewing === t.id && <pre className="pine-library-source" tabIndex={0} aria-label={t.name + ' 的原始碼'}>{source}</pre>}
      </li>
    })}</ul>}
    <p className="pine-library-note">範本是把公開的公式畫出來，「怎麼看」是一般常見的解讀，不是買賣建議。策略回測是用過去的股價模擬，不代表未來的結果。這是回測研究，不是個人化的投資建議，本站也不是持牌的投資顧問。</p>
  </fieldset>
}
