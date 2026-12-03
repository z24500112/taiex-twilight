import { useEffect, useLayoutEffect, useId, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export const glossary:Record<string,{name:string;english?:string;note:string}>={
 E:{name:'投信近5日淨買超占股本比例',note:'五日投信淨買賣超股數／當日有效發行股數。'},
 F:{name:'投信近3日淨買超占成交量比例',note:'三日投信淨買賣超股數合計／三日成交股數合計。'},
 G:{name:'主力近5日淨買超占股本比例',note:'五日主力淨買賣超股數／當日有效發行股數。'},
 MA:{name:'移動平均線',english:'Moving Average',note:'MA5 表示最近5根 K 棒的收盤價平均；週期依目前圖表。'},
 SMA:{name:'簡單移動平均線',english:'Simple Moving Average',note:'最近 N 根有效收盤價的算術平均。'},
 EMA:{name:'指數移動平均線',english:'Exponential Moving Average',note:'完整期間的簡單平均初始化，再以 2／(N＋1) 遞迴加權。'},
 KD:{name:'隨機指標',english:'Stochastic Oscillator',note:'預設9／3／3；K、D由 RSV 遞迴平滑，初始值50。'},
 K:{name:'隨機指標 K 值',note:'由 RSV 平滑；預設 K＝前K×2／3＋RSV／3。'},D:{name:'隨機指標 D 值',note:'由 K 平滑；預設 D＝前D×2／3＋當K／3。'},
 RSV:{name:'未成熟隨機值',english:'Raw Stochastic Value',note:'(收盤－區間最低)／(區間最高－最低)×100；高低相同採50。'},
 MACD:{name:'指數平滑異同移動平均線',english:'Moving Average Convergence Divergence',note:'預設12／26／9；DIF＝EMA12－EMA26；訊號線為 DIF 的 EMA9。'},
 DIF:{name:'快慢指數均線差',english:'Difference',note:'EMA12－EMA26，單位為價格元。'},
 OSC:{name:'MACD 柱狀差值',english:'Oscillator',note:'DIF－訊號線；本站不乘2，單位為價格元。'},
 RSI:{name:'相對強弱指標',english:'Relative Strength Index',note:'預設14根，採 Wilder 平滑上漲與下跌幅度；範圍0～100。'},
 ATR:{name:'平均真實波幅',english:'Average True Range',note:'預設14根；真實波幅包含與前收盤的跳空，採 Wilder 平滑。'},
 PER:{name:'本益比',english:'Price-to-Earnings Ratio',note:'股價相對每股盈餘的倍數；以來源定義為準。'},
 PBR:{name:'股價淨值比',english:'Price-to-Book Ratio',note:'股價相對每股淨值的倍數。'},
 EPS:{name:'每股盈餘',english:'Earnings Per Share',note:'單位每股元；報表期間與公告日期不同，回測須有公告證據。'},
 ROE:{name:'股東權益報酬率',english:'Return on Equity',note:'淨利相對平均股東權益的比例，需核對計算期間。'},
 ROA:{name:'資產報酬率',english:'Return on Assets',note:'淨利相對平均資產的比例，需核對計算期間。'},
 ETF:{name:'指數股票型基金／交易所交易基金',english:'Exchange-Traded Fund',note:'在交易所買賣的基金；公司股本及部分財務條件不適用。'},
 SOP:{name:'標準作業程序',english:'Standard Operating Procedure',note:'本站原有 Excel 籌碼分析流程；規則版本與來源獨立保存。'},
 OHLC:{name:'開盤、最高、最低、收盤',english:'Open / High / Low / Close',note:'一個交易區間內的四個價格。'},
 HLC:{name:'最高、最低、最後成交價',english:'High / Low / Close',note:'興櫃不把前日均價當作開盤價。'},
 CAGR:{name:'年化複合報酬率',english:'Compound Annual Growth Rate',note:'依回測期間換算年度複合報酬；短期間結果可能波動很大。'},
 MDD:{name:'最大回撤',english:'Maximum Drawdown',note:'淨值相對先前最高淨值的最大跌幅。'},
 Sharpe:{name:'夏普比率',english:'Sharpe Ratio',note:'日淨值報酬平均／標準差×√252，預設無風險利率0。'},
 PF:{name:'獲利因子',english:'Profit Factor',note:'已平倉交易總獲利／總虧損絕對值；沒有虧損時不顯示有限倍數。'},
 API:{name:'應用程式介面',english:'Application Programming Interface',note:'網站與資料來源交換資料的介面。'},
 CSV:{name:'逗號分隔值檔案',english:'Comma-Separated Values',note:'可由試算表開啟的文字表格格式。'},
 TWD:{name:'新臺幣',english:'New Taiwan Dollar',note:'本站金額的標準單位。'},
}
export function Term({term,children,description}:{term:string;children?:ReactNode;description?:string}){
 const ref=useRef<HTMLSpanElement>(null),popup=useRef<HTMLDivElement>(null),id=useId();const [open,setOpen]=useState(false),[point,setPoint]=useState({left:0,top:0});const base=term.replace(/^MA\d+$/,'MA');const item=glossary[base];
 const main=term.match(/^主(1|5|10|20)$/);const name=main?`近${main[1]}個交易日主力淨買超占成交量比例`:item?.name||term;
 function place(){const r=ref.current?.getBoundingClientRect();if(!r)return;const height=popup.current?.getBoundingClientRect().height||152;const top=Math.max(8,Math.min(window.innerHeight-height-8,r.bottom+height+8>window.innerHeight?r.top-height-8:r.bottom+8));setPoint({left:Math.max(8,Math.min(r.left,window.innerWidth-Math.min(340,window.innerWidth-16)-8)),top})}
 useLayoutEffect(()=>{if(open)place()},[open,description,term])
 useEffect(()=>{if(!open)return;place();const close=()=>setOpen(false);window.addEventListener('scroll',close,true);window.addEventListener('resize',close);return()=>{window.removeEventListener('scroll',close,true);window.removeEventListener('resize',close)}},[open])
 return <span ref={ref} className="term" tabIndex={0} role="button" aria-expanded={open} aria-describedby={open?id:undefined} onMouseEnter={()=>setOpen(true)} onMouseLeave={()=>setOpen(false)} onFocus={()=>setOpen(true)} onBlur={()=>setOpen(false)} onClick={e=>{e.stopPropagation();setOpen(true)}} onKeyDown={e=>{if(e.key==='Escape'){e.stopPropagation();setOpen(false)}if(e.key==='Enter'||e.key===' '){e.preventDefault();e.stopPropagation();setOpen(v=>!v)}}}>{children||term}{open&&createPortal(<div ref={popup} id={id} role="tooltip" className="term-popup" style={point}><strong>{name}</strong>{item?.english&&<small>{item.english}</small>}<p>{description||item?.note||'尚無完整欄位定義；保留來源原名。'}</p></div>,document.body)}</span>
}
export function GlossaryText({text}:{text:string}){return <>{text.split(/(主(?:20|10|5|1)|MA\d+|\b(?:E|F|G|MA|SMA|EMA|MACD|RSV|KD|DIF|OSC|RSI|ATR|PER|PBR|EPS|ROE|ROA|ETF|SOP|OHLC|HLC|CAGR|MDD|Sharpe|PF|API|CSV|TWD)\b)/g).map((v,i)=>glossary[v]||/^MA\d+$|^主(?:20|10|5|1)$/.test(v)?<Term key={i} term={v}/>:v)}</>}
