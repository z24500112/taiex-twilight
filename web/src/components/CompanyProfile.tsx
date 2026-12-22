import {useEffect, useId, useRef} from 'react'
import {dateText, type Row} from '../api'
import {chainGroups, profileRows, websiteOf, type Company} from '../company-valuation'
import {useResource} from './DataHooks'
import './Company.css'

/** 公司基本資料 (user, 2026-12-22): a lightbox over the stock page. */
export function CompanyProfile({symbol, stock, onClose}: {symbol: string; stock?: Row; onClose: () => void}) {
  const ref = useRef<HTMLDialogElement>(null), id = useId()
  const data = useResource<Company>(`/instruments/${symbol}/company`)
  useEffect(() => {
    const dialog = ref.current!, trigger = document.activeElement as HTMLElement | null
    dialog.showModal()
    return () => {
      dialog.close()
      if (trigger?.isConnected) trigger.focus({preventScroll: true})
    }
  }, [])
  const company = data.data, profile = company?.profile ?? null, site = websiteOf(profile)
  return <dialog ref={ref} className="confirm-dialog company-dialog" aria-labelledby={id}
    onCancel={e => { e.preventDefault(); e.stopPropagation(); onClose() }}
    onKeyDown={e => { if (e.key === 'Escape') e.stopPropagation() }}
    onClick={e => { e.stopPropagation(); if (e.target === e.currentTarget) onClose() }}>
    <div className="company-surface">
      <header><h2 id={id}>{symbol} {stock?.name} 公司基本資料</h2><button type="button" onClick={onClose}>關閉</button></header>
      {data.error && <p className="notice error">{data.error}</p>}
      {!company ? !data.error && <p className="side-chips-note">載入中…</p>
        : !profile ? <p className="side-chips-note">還沒有這家公司的基本資料：每天盤後由證交所、櫃買中心的公開資料更新。</p> : <>
        <section className="company-business"><h3>主要經營業務</h3>
          {profile.business ? <p>{profile.business}</p> : <p className="side-chips-note">還沒有讀到這家公司的經營業務，會從公開資訊觀測站陸續補上。</p>}
        </section>
        {company.chains.length > 0 && <section className="company-business"><h3>產業鏈位置</h3>
          <ul className="company-chains">{chainGroups(company.chains).map(([industry, parts]) => <li key={industry}><b>{industry}</b>{parts.join('；')}</li>)}</ul>
        </section>}
        <dl className="company-facts">
          {profileRows(company, stock).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
          {site && <div><dt>網址</dt><dd><a href={site} target="_blank" rel="noopener noreferrer">{profile.details.website}</a></dd></div>}
        </dl>
        <p className="company-source">資料日期 {dateText(profile.data_date)}，來源：證交所、櫃買中心公開資料{profile.business_at ? `；經營業務：公開資訊觀測站，${dateText(profile.business_at)} 讀取` : ''}。</p>
      </>}
    </div>
  </dialog>
}
