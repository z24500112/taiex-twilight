// 範本規則 (user, 2026-12-23): ready rules a member takes over with one click.
// Prices, volume and the indicators drawn from them are the day's so far;
// investors, holders and valuation are the trading day before's
// (live-daily-v1). `perDay` is about how many stocks a rule finds a day:
// those that held at the close on 2026-12-09 to 12-22, whole market
// (docs/notify.md says how it was counted). Rules for 自選股 have none.
import type {Condition,Operand} from './conditions'
import {defaultBody,newDraft,type NotifyDraft,type NotifyKind} from './notifications.ts'

export type TemplateGroup = 'breakout'|'momentum'|'rebound'|'chips'|'fundamental'|'watch'
export type RuleTemplate = {id:string;group:TemplateGroup;name:string;hint:string;condition:Condition;perDay?:number;starter?:boolean
  /** Only the member's 自選股. */
  watch?:boolean;descending?:boolean;sort?:string;interval?:number;start?:string;end?:string}

export const templateGroups:{id:TemplateGroup;label:string}[] = [
  {id:'breakout',label:'突破轉強'},{id:'momentum',label:'爆量急漲'},{id:'rebound',label:'低檔反彈'},
  {id:'chips',label:'法人與主力'},{id:'fundamental',label:'獲利與評價'},{id:'watch',label:'自選股警示'}]

type Side = string|number|boolean|Operand
const side=(x:Side):Operand=>typeof x==='string'?{field:x}:typeof x==='object'?x:{value:x} as Operand
const is=(left:Side,op:string,right:Side):Condition=>({op,left:side(left),right:side(right)})
const all=(...children:Condition[]):Condition=>({op:'and',children})
const any=(...children:Condition[]):Condition=>({op:'or',children})
const sma=(period:number):Operand=>({field:'sma',period})
const before=(field:string,extra:Partial<Operand>={}):Operand=>({field,lag:1,...extra})
/** Traded enough to get in and out of: 1,000 張 a day over 20 days. */
const traded=is('volume_sma20_lots','gte',1000)

export const ruleTemplates:RuleTemplate[] = [
  {id:'ma20_up',perDay:14,group:'breakout',starter:true,name:'站上月線',hint:'股價由下往上穿越 20 日均線，而且今天的量已超過近 20 日平均。',
    condition:all(is('close','cross_up',sma(20)),is('volume_ratio','gte',1),traded)},
  {id:'ma60_up',perDay:9,group:'breakout',name:'站上季線',hint:'股價由下往上穿越 60 日均線，而且今天的量已超過近 20 日平均。',
    condition:all(is('close','cross_up',sma(60)),is('volume_ratio','gte',1),traded)},
  {id:'boll_up',perDay:8,group:'breakout',name:'突破布林上軌',hint:'股價由下往上穿越布林上軌，漲幅 2% 以上。',
    condition:all(is('close','cross_up','boll_upper'),is('change_rate','gte',0.02),traded)},
  {id:'squeeze_up',perDay:1,group:'breakout',name:'盤整後突破',hint:'近 10 天布林帶寬曾經壓縮，今天股價穿越布林上軌。',
    condition:all({op:'count',window:10,count:1,children:[is('squeeze','eq',true)]},is('close','cross_up','boll_upper'),traded)},
  {id:'high20',perDay:15,group:'breakout',name:'創 20 日新高',hint:'股價超過前 20 天的最高價，而且今天的量已超過近 20 日平均。',
    condition:all(is('close','gt',before('high',{window:20,aggregate:'max'})),is('volume_ratio','gte',1),traded)},
  {id:'bull_ma5',perDay:5,group:'breakout',name:'多頭排列回檔再起',hint:'5、10、20、60 日均線由上往下排列，股價重新站上 5 日線。',
    condition:all(is(sma(5),'gt',sma(10)),is(sma(10),'gt',sma(20)),is(sma(20),'gt',sma(60)),is('close','cross_up',sma(5)),traded)},

  {id:'volume_up',perDay:18,group:'momentum',starter:true,name:'爆量上漲',hint:'今天的量已達近 20 日平均的 2 倍，漲幅 3% 以上。',
    condition:all(is('volume_ratio','gte',2),is('change_rate','gte',0.03),traded)},
  {id:'jump5',perDay:42,group:'momentum',name:'急漲超過 5%',hint:'漲幅超過 5%。',condition:all(is('change_rate','gt',0.05),traded)},
  {id:'near_limit',perDay:14,group:'momentum',name:'接近漲停',hint:'漲幅 9% 以上。',condition:all(is('change_rate','gte',0.09),traded)},
  {id:'gap_up',perDay:28,group:'momentum',name:'跳空開高走高',hint:'開盤價高於昨天最高價，而且現在價格高於開盤價。',
    condition:all(is('open','gt',before('high')),is('close','gt','open'),is('change_rate','gte',0.03),traded)},
  {id:'early_volume',group:'momentum',name:'早盤異常放量',hint:'09:15 到 10:30 之間，累計量達前 5 天同時段的 3 倍，漲幅 2% 以上。',interval:5,start:'09:15',end:'10:30',
    condition:all(is({field:'intraday_volume_ratio',at:'latest'},'gte',3),is('change_rate','gte',0.02),traded)},

  {id:'kd_up',perDay:20,group:'rebound',name:'KD 低檔黃金交叉',hint:'前一天 K 值在 25 以下，今天 K 值由下往上穿越 D 值。',
    condition:all(is(before('k'),'lt',25),is('k','cross_up','d'),traded)},
  {id:'rsi_up',perDay:4,group:'rebound',name:'RSI 脫離超賣',hint:'14 日 RSI 由下往上穿越 30。',
    condition:all(is({field:'rsi',period:14},'cross_up',30),traded)},
  {id:'boll_back',perDay:8,group:'rebound',name:'站回布林下軌',hint:'前一天收在布林下軌之下，今天重新站回下軌之上。',
    condition:all(is('close','cross_up','boll_lower'),traded)},
  {id:'far_below',perDay:5,group:'rebound',name:'跌深反彈',hint:'股價低於月線 10% 以上，今天上漲超過 2%。',
    condition:all(is({field:'bias',period:20},'lte',-0.1),is('change_rate','gte',0.02),traded)},
  {id:'macd_up',perDay:5,group:'rebound',name:'MACD 翻正',hint:'MACD 柱狀差值由負轉正，而且股價在月線之上。',
    condition:all(is('osc','cross_up',0),is('close','gt',sma(20)),is('change_rate','gt',0),traded)},

  {id:'trust_days',perDay:6,group:'chips',name:'投信連買且續漲',hint:'到前一天為止投信連買 3 天以上，5 天買超達股本 0.3%，今天漲 2% 以上。',
    condition:all(is('trust_days','gte',3),is('trust_capital5','gte',0.003),is('change_rate','gte',0.02),traded)},
  {id:'both_buy',perDay:3,group:'chips',name:'外資投信同步買超',hint:'到前一天為止外資與投信都連買 2 天以上，今天漲 2% 以上。',
    condition:all(is('foreign_days','gte',2),is('trust_days','gte',2),is('change_rate','gte',0.02),traded)},
  {id:'rank50',perDay:12,group:'chips',name:'外投本比前 50 名上漲',hint:'近 5 天外資加投信買超占股本，排名全市場前 50 名，今天漲 2% 以上。',
    condition:all(is('foreign_trust_rank5','lte',50),is('change_rate','gte',0.02),traded)},
  {id:'broker5',perDay:5,group:'chips',name:'主力大買後轉強',hint:'近 5 天主力買超占成交量 10% 以上，今天站上 5 日線。',
    condition:all(is('m5','gte',0.1),is('close','cross_up',sma(5)),traded)},
  {id:'holder1000',perDay:4,group:'chips',name:'大戶增加又站上月線',hint:'最近一週千張以上大戶持股增加 0.5 個百分點以上，今天站上 20 日均線。',
    condition:all(is('large_holder_change1000','gte',0.5),is('close','cross_up',sma(20)),traded)},

  {id:'growth20',perDay:7,group:'fundamental',name:'預估獲利成長且站上月線',hint:'未來四季的預估每股盈餘比近四季高 20% 以上，今天站上 20 日均線。',
    condition:all(is('valuation_growth','gte',0.2),is('close','cross_up',sma(20)),traded)},
  {id:'revenue30',perDay:17,group:'fundamental',name:'營收大增且站上月線',hint:'最新月營收比去年同月多 30% 以上，今天站上 20 日均線。',
    condition:all(is('revenue_yoy','gte',0.3),is('close','cross_up',sma(20)),traded)},
  {id:'margin30',perDay:5,group:'fundamental',name:'高毛利、高報酬率站上月線',hint:'最新一季毛利率 30% 以上、單季股東權益報酬率 4% 以上，今天站上 20 日均線。',
    condition:all(is('gross_margin','gte',0.3),is('roe','gte',0.04),is('close','cross_up',sma(20)),traded)},
  {id:'yield5',perDay:8,group:'fundamental',name:'高殖利率站上月線',hint:'殖利率 5% 以上，今天站上 20 日均線。',
    condition:all(is('dividend_yield','gte',0.05),is('close','cross_up',sma(20)),is('volume_sma20_lots','gte',500))},
  {id:'low_per',perDay:15,group:'fundamental',name:'低本益比、高報酬率又上漲',hint:'本益比 15 倍以下、近四季股東權益報酬率 12% 以上，今天漲 2% 以上。',
    condition:all(is('per','gt',0),is('per','lte',15),is('roe4','gte',0.12),is('change_rate','gte',0.02),traded)},

  {id:'watch_move',group:'watch',starter:true,watch:true,name:'自選股漲跌超過 3%',hint:'自選股漲或跌超過 3%。',
    condition:any(is('change_rate','gte',0.03),is('change_rate','lte',-0.03))},
  {id:'watch_volume',group:'watch',watch:true,name:'自選股爆量',hint:'自選股今天的量已達近 20 日平均的 2 倍。',condition:all(is('volume_ratio','gte',2)),sort:'volume_ratio'},
  {id:'watch_ma20_down',group:'watch',watch:true,descending:false,name:'自選股跌破月線',hint:'自選股由上往下跌破 20 日均線。',condition:all(is('close','cross_down',sma(20)))},
  {id:'watch_ma60_down',group:'watch',watch:true,descending:false,name:'自選股跌破季線',hint:'自選股由上往下跌破 60 日均線。',condition:all(is('close','cross_down',sma(60)))},
  {id:'watch_boll_down',group:'watch',watch:true,descending:false,name:'自選股跌破布林下軌',hint:'自選股由上往下跌破布林下軌。',condition:all(is('close','cross_down','boll_lower'))},
  {id:'watch_drop5',group:'watch',watch:true,descending:false,name:'自選股急跌 5%',hint:'自選股跌幅超過 5%。',condition:all(is('change_rate','lte',-0.05))},
  {id:'watch_kd_down',group:'watch',watch:true,descending:false,name:'自選股 KD 高檔死亡交叉',hint:'前一天 K 值在 75 以上，今天 K 值由上往下穿越 D 值。',
    condition:all(is(before('k'),'gt',75),is('k','cross_down','d'))},
  {id:'watch_trust_sell',group:'watch',watch:true,descending:false,name:'自選股投信連賣又下跌',hint:'到前一天為止投信連賣 3 天以上，今天下跌 2% 以上。',
    condition:all(is('trust_days','lte',-3),is('change_rate','lte',-0.02))},
]

/** A template as a new rule: on, to where the member can be reached. */
export function templateDraft(t:RuleTemplate,channels:NotifyKind[]=['browser']):NotifyDraft {
  const base=newDraft()
  return {...base,name:t.name,enabled:true,interval_minutes:t.interval??base.interval_minutes,start_time:t.start??base.start_time,end_time:t.end??base.end_time,
    body_template:defaultBody,channels:channels.length?channels:['browser'],
    definition:{...base.definition,watch_only:!!t.watch,condition:structuredClone(t.condition),sort:{field:t.sort??'change_rate'},descending:t.descending??true}}
}
