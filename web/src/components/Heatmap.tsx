import {memo,useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react'
import {dateText,fmt,timeText,type Row} from '../api'
import {formatSigned} from '../chart'
import {heatGroups,heatLayout,heatSummary,inYi,type Block,type HeatRow,type Rect,type Tile} from '../heatmap'
import {heatColor} from '../intraday'
import {currentQuotes} from '../realtime'
import {useResource,useTaipeiDate} from './DataHooks'
import {LiveStatus} from './Realtime'
import {useBackCloses,usePhone} from '../phone'
import {PhoneFind,PhonePick} from './PhoneList'
import {useStoredChoice,type Tabs} from './TabList'
import './Heatmap.css'

const markets:Tabs<'listed'|'twse'|'tpex'|'emerging'> = [['listed','上市＋上櫃'],['twse','上市'],['tpex','上櫃'],['emerging','興櫃']]
const kinds:Tabs<'stock'|'etf'> = [['stock','股票'],['etf','ETF']]
const bases:Tabs<'amount'|'market_value'> = [['amount','成交金額'],['market_value','市值']]
const ranges:Tabs<'3'|'5'|'10'> = [['3','±3%'],['5','±5%'],['10','±10%']]
const limits:Tabs<'300'|'600'|'all'> = [['300','前 300 大'],['600','前 600 大'],['all','全部']]
const ranks:Tabs<'up'|'down'|'size'> = [['up','漲幅'],['down','跌幅'],['size','占比']]

function Choice<T extends string>({label,tabs,value,onChange}:{label:string;tabs:Tabs<T>;value:T;onChange:(next:T)=>void}) {
  return <div className="heat-choice" role="group" aria-label={label}><span>{label}</span>
    {tabs.map(([id,text])=><button key={id} type="button" aria-pressed={value===id} className={value===id?'active':''} onClick={()=>onChange(id)}>{text}</button>)}</div>
}
const signed = (v:number|null|undefined) => v==null?'—':formatSigned(v)+'%'
const weekday = (day:string) => '日一二三四五六'[new Date(day+'T00:00:00Z').getUTCDay()]
const direction = (v:number|null|undefined) => (v??0)>0?'up':(v??0)<0?'down':''

/** 熱力圖 (user, 2026-12-23: 「優化熱力圖的UIUX」): the market by industry,
 *  each with its own change; the biggest stocks by name, the others of an
 *  industry in one tile; a list of industries beside it that opens one, and
 *  of its stocks once one is open. Everything but the market, the kind and
 *  the area is picked from the quotes at hand, at once. */
export function HeatmapPage({openStock}:{openStock:(symbol:string)=>void}) {
  const [market,setMarket]=useStoredChoice('twstock:heat-market',markets,'listed'),[kind,setKind]=useStoredChoice('twstock:heat-kind',kinds,'stock')
  const [basis,setBasis]=useStoredChoice('twstock:heat-basis',bases,'amount'),[range,setRange]=useStoredChoice('twstock:heat-range',ranges,'5')
  const [limit,setLimit]=useStoredChoice('twstock:heat-limit',limits,'300'),[rank,setRank]=useStoredChoice('twstock:heat-rank',ranks,'up')
  const [watch,setWatch]=useState(false),[search,setSearch]=useState(''),[industry,setIndustry]=useState(''),[full,setFull]=useState(false)
  const phone=usePhone();useBackCloses(!!phone&&!!industry,()=>setIndustry(''))
  // '' is the newest day: today once something has traded, until then the
  // trading day before (user, 2026-12-24). The nineteen before it stay as they are.
  const [asked,setAsked]=useState(''),[pace,setPace]=useState(10000)
  const data=useResource<Row>('/realtime/heatmap?'+new URLSearchParams({market,kind,basis,...(asked?{date:asked}:{})}),asked?0:pace)
  const today=useTaipeiDate(), scale=Number(range)
  const shown=String(data.data?.date||''), live=!!shown&&shown===today
  useEffect(()=>{if(data.data)setPace(data.data.date===data.data.today?10000:30000)},[data.data])
  const current=useMemo(()=>{
    const items=(data.data?.items||[]) as HeatRow[]
    return data.data?.date===data.data?.today?currentQuotes<HeatRow>(items,shown):items
  },[data.data,shown])
  // The list while the next day is read.
  const [days,setDays]=useState<string[]>([])
  useEffect(()=>{if(data.data?.days)setDays(data.data.days)},[data.data])
  const at=Math.max(0,days.indexOf(asked||shown)), pick=(to:number)=>setAsked(to>0?days[to]:'')
  const scope=useMemo(()=>watch?current.filter(r=>r.watched):current,[current,watch])
  const query=search.trim().toLowerCase()
  const found=useMemo(()=>(r:HeatRow)=>!!query&&(r.symbol.toLowerCase().startsWith(query)||r.name.toLowerCase().includes(query)),[query])
  const groups=useMemo(()=>heatGroups(scope,limit==='all'||watch?Infinity:Number(limit),found),[scope,limit,watch,found])
  const open=groups.find(g=>g.name===industry), rows=useMemo(()=>industry?scope.filter(r=>r.industry===industry):scope,[scope,industry])
  const summary=useMemo(()=>heatSummary(rows),[rows]), matches=useMemo(()=>query?rows.filter(found).length:0,[rows,found,query])
  const total=groups.reduce((sum,g)=>sum+g.value,0)

  // The tiles' text follows the size they are drawn at.
  const box=useRef<HTMLDivElement>(null),[size,setSize]=useState({width:1000,height:640})
  useLayoutEffect(()=>{
    const node=box.current
    if (!node) return
    const measure=()=>{
      const width=Math.round(node.clientWidth), height=phone?Math.max(220,window.innerHeight-(phone==='landscape'?100:236)):full?Math.max(360,window.innerHeight-Math.round(node.getBoundingClientRect().top)-24):width<640?540:Math.min(900,Math.max(520,window.innerHeight-250))
      setSize(old=>old.width===width&&old.height===height?old:{width,height})
    }
    measure()
    const watcher=new ResizeObserver(measure);watcher.observe(node);window.addEventListener('resize',measure)
    return ()=>{watcher.disconnect();window.removeEventListener('resize',measure)}
  },[full,phone,rows.length>0]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(()=>{
    if (!full&&!industry) return
    const back=(e:KeyboardEvent)=>{if(e.key==='Escape'&&!document.querySelector('dialog[open],[role="dialog"]'))industry?setIndustry(''):setFull(false)}
    window.addEventListener('keydown',back)
    return ()=>window.removeEventListener('keydown',back)
  },[full,industry])

  const blocks=useMemo(()=>heatLayout(open?heatGroups(rows,Infinity):groups,size.width,size.height,open?.name),[groups,open,rows,size])

  const share=(v:number)=>total>0?v/total*100:0
  const ranked=open?[...rows].sort((a,b)=>rank==='size'?b.value-a.value:((rank==='up'?-1:1)*((a.change_rate??0)-(b.change_rate??0)))||b.value-a.value)
    :[...groups].sort((a,b)=>rank==='size'?b.value-a.value:((rank==='up'?-1:1)*((a.change??0)-(b.change??0)))||b.value-a.value)
  const most=Math.max(1,...ranked.map(x=>Math.abs(('change_rate' in x?x.change_rate:x.change)??0)))
  const counted=summary.up+summary.flat+summary.down
  const breadth=<div className="heat-breadth">
        <div className="heat-breadth-bar" aria-hidden><i className="up" style={{flexGrow:summary.up}}/><i className="flat" style={{flexGrow:summary.flat}}/><i className="down" style={{flexGrow:summary.down}}/></div>
        <p><b className="up">上漲 {fmt(summary.up)}</b>{summary.limitUp>0&&<span className="up">（漲停 {summary.limitUp}）</span>}<span>平盤 {fmt(summary.flat)}</span><b className="down">下跌 {fmt(summary.down)}</b>{summary.limitDown>0&&<span className="down">（跌停 {summary.limitDown}）</span>}
          <span>成交 {inYi(summary.amount)}</span><span>{fmt(counted)} 檔</span></p>
      </div>
  const legend=<div className="heat-legend" role="group" aria-label="顏色範圍"><span className="heat-gradient" aria-hidden>{[-1,-.66,-.33,0,.33,.66,1].map(n=><i key={n} style={{background:heatColor(n*scale,scale)}}/>)}</span>
              {ranges.map(([id,text])=><button key={id} type="button" aria-pressed={range===id} className={range===id?'active':''} title={`漲跌 ${id}% 以上用最深的顏色`} onClick={()=>setRange(id)}>{text}</button>)}</div>
  const tiles=<HeatTiles blocks={blocks} height={size.height} scale={scale} basis={basis} total={open?open.value:total} found={query?found:null}
            label={(open?`${open.name}的`:'依產業分組的台股')+(live?'即時':dateText(shown))+'熱力圖'} onStock={openStock} onIndustry={setIndustry}/>
  const ranking=<aside className="heat-rank" aria-label={open?`${open.name}個股排行`:'產業排行'}>
          <div className="heat-rank-head"><h3>{open?'個股排行':'產業排行'}</h3><div role="group" aria-label="排行方式">{ranks.map(([id,text])=><button key={id} type="button" aria-pressed={rank===id} className={rank===id?'active':''} onClick={()=>setRank(id)}>{text}</button>)}</div></div>
          <ol style={{maxHeight:size.width<640?undefined:size.height-6}}>{ranked.map(x=>{
            const stock='symbol' in x, change=stock?x.change_rate:x.change
            return <li key={stock?x.symbol:x.name}><button type="button" onClick={()=>stock?openStock(x.symbol):setIndustry(x.name)}>
              <span className="heat-rank-name">{stock?<>{x.name}<small>{x.symbol}</small></>:x.name}</span><b className={direction(change)}>{signed(change)}</b>
              <span className="heat-rank-bar" aria-hidden><i className={direction(change)} style={{width:Math.abs(change??0)/most*50+'%'}}/></span>
              <small className="heat-rank-more">{stock?`${fmt(x.close,2)} 元 · ${inYi(x.total_amount??0)}`:`漲 ${x.up} 跌 ${x.down} · 占 ${fmt(share(x.value),1)}%`}</small>
            </button></li>})}</ol>
        </aside>
  const nothing=<div className="empty heatmap-empty"><h3>{data.loading?'讀取行情…':watch&&current.length?'自選股這一天沒有行情':'這一天沒有行情'}</h3>
      <p>{watch&&current.length?'把股票加入自選股後，會在這裡看到它們。':'請選擇其他日期或市場。'}</p></div>
  const note=<p className="source-note">產業漲跌是各股依面積大小加權的平均。{basis==='market_value'?'市值採最新已公布的數字。':''}缺少{basis==='amount'?'成交金額':'市值'}而未畫出 {fmt(data.data?.missing||0)} 檔{live?`，已排除不是今天的行情 ${fmt(data.data?.excluded_count||0)} 檔`:'；過去的日期用正式收盤資料，含盤後交易'}。產業依交易所分類，同時列在兩類的取較細的一類。</p>
  const dayPicker=<><button type="button" disabled={at>=days.length-1} onClick={()=>pick(at+1)}>‹ 前一天</button>
        <select aria-label="熱力圖日期" value={days[at]||''} onChange={e=>pick(days.indexOf(e.target.value))}>
          {days.map(d=><option key={d} value={d}>{dateText(d)}（週{weekday(d)}）{d===today?'今天':''}</option>)}</select>
        <button type="button" disabled={at<=0} onClick={()=>pick(at-1)}>後一天 ›</button></>
  const whereNow=open?<nav aria-label="目前位置"><button type="button" onClick={()=>setIndustry('')}>← 全部產業</button><b>{open.name}</b><span className={direction(open.change)}>{signed(open.change)}</span><small>{open.count} 檔 · 占 {fmt(share(open.value),1)}%</small></nav>:null
  if (phone) {
    const set=[market!=='listed',kind!=='stock',basis!=='amount',limit!=='300',watch].filter(Boolean).length
    return <><LiveStatus/><section className="heat-panel phone-heat" aria-label="台股產業熱力圖">
      <PhoneFind search={search} onSearch={setSearch} label="在熱力圖中找股票" placeholder="標出股票：代號或名稱" title="設定" count={set} onReset={()=>{setMarket('listed');setKind('stock');setBasis('amount');setLimit('300');setWatch(false);setIndustry('')}} filters={<>
        <PhonePick label="市場" tabs={markets} value={market} onPick={v=>{setMarket(v);setIndustry('')}}/>
        <PhonePick label="標的" tabs={kinds} value={kind} onPick={v=>{setKind(v);setIndustry('')}}/>
        <PhonePick label="面積代表" tabs={bases} value={basis} onPick={setBasis}/>
        <PhonePick label="單獨畫出" tabs={limits} value={limit} onPick={setLimit}/>
        <PhonePick label="漲跌多少用最深的顏色" tabs={ranges} value={range} onPick={setRange}/>
        <label className="checkbox"><input type="checkbox" checked={watch} onChange={e=>setWatch(e.target.checked)}/>只看自選股</label></>}/>
      <div className="heat-day" role="group" aria-label="顯示哪一天">{dayPicker}</div>
      {query&&<p className="small-note" role="status">{matches?`標出 ${matches} 檔`:'沒有符合的股票'}</p>}
      {data.error&&<p className="notice error">{data.error}</p>}
      {rows.length?<>{breadth}<div className="heat-bar">{whereNow??<small>點一下產業放大，再點股票看個股{live&&summary.at?`・${timeText(summary.at).split(' ').at(-1)}`:''}</small>}</div><div ref={box}>{tiles}</div>{ranking}</>:nothing}
      <details className="phone-note"><summary>這張圖怎麼看</summary><p>面積是{basis==='amount'?'當天的成交金額':'市值'}，顏色是當天的漲跌幅：紅漲、綠跌，越深幅度越大。</p>{note}</details>
    </section></>
  }
  return <><LiveStatus/><section className={'panel heat-panel'+(full?' heat-full':'')} aria-label="台股產業熱力圖">
    <div className="heat-top">
      <div><h2>台股產業熱力圖</h2><p>{live&&summary.at?`行情時間 ${timeText(summary.at)}`:shown?`${dateText(shown)}（週${weekday(shown)}）正式收盤`:'—'} · 面積是{basis==='amount'?'當天的成交金額':'市值'}，顏色是當天的漲跌幅</p>
        {!live&&!asked&&!!shown&&<p className="heat-note" role="status">今天還沒有成交，先顯示最近一個交易日；開盤有成交後會自動換成今天。</p>}</div>
      <div className="heat-day" role="group" aria-label="顯示哪一天">
        {dayPicker}
      </div>
      <button type="button" className="heat-expand" aria-pressed={full} onClick={()=>setFull(!full)}>{full?'離開全螢幕':'全螢幕'}</button>
    </div>
    <div className="heat-controls">
      <Choice label="市場" tabs={markets} value={market} onChange={v=>{setMarket(v);setIndustry('')}}/>
      <Choice label="標的" tabs={kinds} value={kind} onChange={v=>{setKind(v);setIndustry('')}}/>
      <Choice label="面積" tabs={bases} value={basis} onChange={setBasis}/>
      <Choice label="單獨顯示" tabs={limits} value={limit} onChange={setLimit}/>
      <div className="heat-find"><input type="search" aria-label="在熱力圖中找股票" placeholder="找股票：代號或名稱" value={search} onChange={e=>setSearch(e.target.value)}/>
        {query&&<small role="status">{matches?`標出 ${matches} 檔`:'沒有符合的股票'}</small>}</div>
      <label className="heat-watch"><input type="checkbox" checked={watch} onChange={e=>setWatch(e.target.checked)}/>只看自選股</label>
    </div>
    {data.error&&<p className="notice error">{data.error}</p>}
    {rows.length?<>
      {breadth}
      <div className="heat-layout">
        <div className="heat-map">
          <div className="heat-bar">
            {open?whereNow
              :<small>點產業名稱放大，點股票看個股</small>}
            {legend}
          </div>
          <div ref={box}>{tiles}</div>
        </div>
        {ranking}
      </div>
    </>:nothing}
    {note}
  </section></>
}

/** The map itself: a block for each industry, its stocks as tiles in it. The
 *  ranking beside it gives the same to a keyboard and a screen reader. */
const HeatTiles=memo(function HeatTiles({blocks,height,scale,basis,total,found,label,onStock,onIndustry}:{blocks:Block[];height:number;scale:number;basis:string;total:number
  found:((r:HeatRow)=>boolean)|null;label:string;onStock:(symbol:string)=>void;onIndustry:(name:string)=>void}) {
  const [over,setOver]=useState<{tile:Tile;block:Block}|null>(null), map=useRef<HTMLDivElement>(null), phone=usePhone()
  // The card follows the tile's own figures as they refresh.
  const tile=over&&blocks.find(b=>b.group.name===over.block.group.name)?.tiles.find(t=>t.row?t.row.symbol===over.tile.row?.symbol:!over.tile.row)
  const card=over&&tile?place(over.block.x+tile.x,over.block.y+tile.y,tile,map.current?.clientWidth??0,height):null
  return <div ref={map} className="heat-tiles" role="group" aria-label={label} style={{height}} onMouseLeave={()=>setOver(null)}>
    {blocks.map(b=><div key={b.group.name} className="heat-block" style={{left:b.x,top:b.y,width:b.width,height:b.height}}>
      {b.header>0&&<button type="button" tabIndex={-1} className="heat-block-name" style={{height:b.header}} onMouseEnter={()=>setOver(null)} onClick={()=>onIndustry(b.group.name)} title={`${b.group.name}：放大看 ${b.group.count} 檔`}>
        <b>{b.group.name}</b>{b.width>=92&&<span className={direction(b.group.change)}>{signed(b.group.change)}</span>}</button>}
      {b.tiles.map(t=>{
        const change=t.row?t.row.change_rate:t.rest!.change, hit=!!t.row&&!!found?.(t.row)
        return <button key={t.row?.symbol??'rest'} type="button" tabIndex={-1} data-symbol={t.row?.symbol} className={'heat-tile'+(t.rest?' rest':'')+(found?hit?' hit':' dim':'')}
          aria-label={t.row?`${t.row.symbol} ${t.row.name} ${signed(change)}`:`${b.group.name}其他 ${t.rest!.count} 檔 ${signed(change)}`}
          style={{left:t.x,top:t.y,width:t.width,height:t.height,background:heatColor(change,scale)}} onMouseEnter={()=>{if(!phone)setOver({tile:t,block:b})}}
          onClick={()=>t.row&&(!phone||blocks.length===1||t.width>=44&&t.height>=34)?onStock(t.row.symbol):onIndustry(b.group.name)}>
          {t.font>0&&<span style={{fontSize:t.font}}>{t.row?t.row.name:`其他 ${t.rest!.count} 檔`}</span>}{t.change&&<small style={{fontSize:Math.max(10,t.font*0.82)}}>{signed(change)}</small>}</button>})}
    </div>)}
    {card&&tile&&<div className="heat-card" style={card} aria-hidden>{tile.row?<StockCard row={tile.row} share={tile.row.value/total*100} basis={basis}/>
      :<><b>{tile.group} 其他 {tile.rest!.count} 檔</b><p className={direction(tile.rest!.change)}>{signed(tile.rest!.change)}</p><small>占 {fmt(tile.rest!.value/total*100,1)}%，點一下看全部</small></>}</div>}
  </div>
})

/** Beside the tile, on the side with room. */
function place(x:number,y:number,t:Rect,width:number,height:number) {
  const card={width:216,height:150}
  const left=x+t.width+8+card.width<=width?x+t.width+8:x-8-card.width>=0?x-8-card.width:Math.max(0,Math.min(width-card.width,x+t.width/2-card.width/2))
  return {left,top:Math.max(0,Math.min(height-card.height,y)),width:card.width}
}
function StockCard({row:q,share,basis}:{row:HeatRow;share:number;basis:string}) {
  return <><b>{q.name}<small>{q.symbol} · {q.industry}</small></b><p className={direction(q.change_rate)}>{fmt(q.close,2)} 元　{signed(q.change_rate)}</p>
    <dl><dt>成交</dt><dd>{inYi(q.total_amount??0)} · {fmt((q.total_volume??0)/1000)} 張</dd><dt>市值</dt><dd>{q.market_value?inYi(q.market_value):'—'}</dd>
      <dt>{basis==='amount'?'占成交':'占市值'}</dt><dd>{fmt(share,share<1?2:1)}%</dd><dt>最後成交</dt><dd>{timeText(q.source_time)}</dd></dl></>
}
