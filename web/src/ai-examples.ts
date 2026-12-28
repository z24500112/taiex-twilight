// 可以請 AI 做什麼 (user, 2026-12-29: 「怕使用者不知道接入後要幹嘛」): things to say, copied as they
// are, each with what comes of it. 優化回測策略 and 優化選股條件 first: what the user expects to
// be asked for most. Every one is within the tools of internal/httpapi/ai_tools*.go.
import type {AIScope} from './ai-connections'

export type AIExample = {name:string;say:string;get:string;needs:Extract<AIScope,'read'|'run'>}
export type AIExamples = {id:string;name:string;note:string;items:AIExample[]}

export const exampleGroups:AIExamples[]=[
  {id:'tune',name:'優化策略',note:'讓它找問題、試改法，再驗證',items:[
    {name:'提高回測報酬率',say:'看我最近一次的回測，幫我優化這個策略，讓報酬率更高，但最大回落不要變差。一次改一個地方，並留最後一年來驗證。',get:'哪裡賠錢、改了什麼，以及新舊版本的成績對照。',needs:'run'},
    {name:'找出賠錢的原因',say:'我最近一次的回測，賠錢的交易有什麼共同點？給我一個最值得先改的地方。',get:'賣出原因、賠最多的股票，和一個具體建議。',needs:'read'},
    {name:'停損設多少好',say:'把我最近的策略用停損 5%、8%、10% 各跑一次回測，告訴我哪一種比較好、為什麼。',get:'每一種的報酬、回落和勝率並排比較。',needs:'run'},
    {name:'把想法變成策略',say:'我想做「跌深反彈」，幫我把想法變成買賣規則，先用最近一年回測看看。',get:'完整的進出場規則和第一份回測。',needs:'run'},
  ]},
  {id:'screen',name:'優化選股條件',note:'選得更準、檔數剛剛好',items:[
    {name:'讓選股更準',say:'幫我優化我的選股範本：先看最近 20 天每天選出幾檔，再用回測比較原本的條件和你改過的條件，哪一種選到之後比較會漲。',get:'新舊條件的對照：每天檔數、之後的平均報酬、勝率。',needs:'run'},
    {name:'選出太多檔',say:'我的選股範本每天選出太多檔，看不完。幫我找出加哪一條條件最有效，縮到 20 檔以內。',get:'每加一條條件後剩幾檔，和建議加哪一條。',needs:'run'},
    {name:'一檔都選不到',say:'我的選股範本最近都選不到股票，幫我看是哪一條條件太嚴，建議怎麼放寬。',get:'卡住的那一條條件，和放寬後會選到幾檔。',needs:'run'},
    {name:'這組條件有沒有用',say:'把我的選股範本拿去回測：選到就隔天買進，抱 10 天賣出。過去一年賺不賺錢？有沒有贏大盤？',get:'平均報酬、勝率，和同期大盤的比較。',needs:'run'},
  ]},
  {id:'pick',name:'挑股票',note:'沒有想法也可以，讓它先提條件',items:[
    {name:'幫我挑幾檔',say:'從趨勢、籌碼、基本面三個角度，幫我挑出值得研究的股票，最多 10 檔，每一檔都要寫理由和風險。',get:'交叉比對後的短名單，每一檔都有數字當理由。',needs:'run'},
    {name:'用一句話選股',say:'找外資和投信近 5 日都買超、股價剛站上月線，而且成交金額超過 1 億的股票。',get:'它會把這句話變成選股條件，執行後列出名單。',needs:'run'},
    {name:'健檢一檔股票',say:'幫我健檢 2330，最後列出三個要注意的地方。',get:'走勢、法人、主力、大戶、融資、估值與處置風險。',needs:'read'},
    {name:'兩檔比一比',say:'比較 2330 和 2454 的估值、營收成長和最近的法人買賣，整理成表格。',get:'並排的比較表，和兩邊各自的優缺點。',needs:'read'},
  ]},
  {id:'daily',name:'每天看盤',note:'省下自己一頁一頁點的時間',items:[
    {name:'盤後重點',say:'整理今天的盤後重點，順便看我的自選股有什麼變化。',get:'大盤、資金流向、處置股、新聞，和自選股裡漲跌最多的幾檔。',needs:'read'},
    {name:'資金跑去哪',say:'今天錢往哪些產業流？流入最多的產業裡，法人和主力也在買的有哪幾檔？',get:'產業排名，加上值得再看的股票。',needs:'read'},
    {name:'處置風險',say:'我的自選股裡，有沒有明天可能被處置的？為什麼？',get:'推論名單和你的自選股比對的結果。',needs:'read'},
  ]},
  {id:'auto',name:'自動化與提醒',note:'設定一次，之後它自己跑',items:[
    {name:'每天自動選股',say:'把剛剛的選股條件存成範本，每天資料更新完就自動選股，並通知我。',get:'存好的範本，每天附上 Excel 的通知。',needs:'run'},
    {name:'寫一個指標',say:'幫我寫一個布林通道突破的 Pine 指標，先試算 20 檔給我看，沒問題再設定收盤後通知。',get:'可以直接用的程式碼、試算結果，和還沒啟用的通知。',needs:'run'},
    {name:'買進後提醒我',say:'我昨天用 100 元買進 2603，持有滿 10 天，或收盤跌破月線時提醒我。',get:'一筆個股提醒，條件成立時會通知你。',needs:'run'},
  ]},
]

/** One of each kind, for somebody who has just connected. */
export const firstExamples:AIExample[]=exampleGroups.slice(0,4).map(g=>g.items[0])
export const needText={read:'「查詢」就可以',run:'要勾「建立、修改與執行」'} as const
