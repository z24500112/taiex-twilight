// 安裝導覽 (user, 2026-12-28): how each AI is connected, a step at a time.
// Where a service moves its buttons, this file alone changes. The steps follow
// the services' own documentation as read on 2026-12-28.

export type GuideContext = {url:string;key:string}
export type GuidePicture = {title:string;rows:{kind:'field'|'button'|'item'|'text';label:string;value?:string;focus?:boolean}[]}
export type GuideStep = {text:string;detail?:string;link?:{label:string;url:string};copy?:{label:string;value:(c:GuideContext)=>string;block?:boolean}[];picture?:(c:GuideContext)=>GuidePicture}
export type Guide = {id:string;name:string;summary:string
  /** How it is let in: by the member signing in here, or with a key. */
  by:'login'|'key'
  plan:string;phone:string
  steps:GuideStep[];after:string;notes?:string[]}

export const siteName='暮盤'
/** A command names a server without spaces or Chinese. */
export const serverName='mupan'

const agree:GuideStep={text:'瀏覽器會跳到暮盤。登入後勾選要給的權限，按「同意並接上」。',detail:'AI 軟體只會拿到這條連線，看不到你的帳號密碼。',
  picture:()=>({title:'暮盤',rows:[{kind:'text',label:'要讓這個 AI 使用你的暮盤帳號嗎？'},{kind:'item',label:'☑ 查詢'},{kind:'item',label:'☑ 建立、修改與執行'},{kind:'button',label:'同意並接上',focus:true}]})}
const address=(label='連線網址')=>[{label,value:(c:GuideContext)=>c.url}]

export function localConfig(c:GuideContext):string {
  return JSON.stringify({mcpServers:{[serverName]:{url:c.url,headers:{Authorization:'Bearer '+c.key}}}},null,2)
}

export const guides:Guide[]=[
  {id:'claude',name:'Claude',summary:'網頁、手機、桌面版',by:'login',plan:'免費版可加 1 個；Pro、Max 可加多個。Team、Enterprise 要由擁有者加入。',phone:'在網頁加入一次，手機用同一個帳號就能用。',
    steps:[
      {text:'打開 Claude 的連接器頁面。',link:{label:'開啟 Claude 連接器',url:'https://claude.ai/customize/connectors'},picture:()=>({title:'Claude › Connectors',rows:[{kind:'button',label:'+ Add',focus:true},{kind:'item',label:'Browse connectors'},{kind:'item',label:'Add custom connector',focus:true}]}),detail:'按「+ Add」，再選「Add custom connector」。'},
      {text:'貼上連線網址，名稱填「暮盤」，按「Continue」。',copy:address(),picture:c=>({title:'Add custom connector',rows:[{kind:'field',label:'Name',value:siteName},{kind:'field',label:'URL',value:c.url,focus:true},{kind:'button',label:'Continue',focus:true}]})},
      {text:'登入方式保持自動偵測到的「OAuth」，按「Add」。如果出現「Connect」，也按下去。',picture:()=>({title:'Sign-in method',rows:[{kind:'item',label:'◉ OAuth',focus:true},{kind:'item',label:'○ API key'},{kind:'item',label:'○ No sign-in'},{kind:'button',label:'Add',focus:true}]})},
      agree,
      {text:'回到 Claude，在對話框按「+」→「Connectors」，確認「暮盤」是打開的。'},
    ],after:'開一個新對話，直接問就可以。'},
  {id:'chatgpt',name:'ChatGPT',summary:'網頁版、應用程式',by:'login',plan:'官方目前只寫明 Business、Enterprise 與 Edu 可以加入，Business 要由管理員建立。個人的 Plus、Pro 沒有寫明，可以先試試看。',phone:'在網頁版加入一次，應用程式用同一個帳號也能用。',
    steps:[
      {text:'打開 ChatGPT 的外掛頁面，按加號，選「Add custom MCP server」。',link:{label:'開啟 ChatGPT 外掛頁面',url:'https://chatgpt.com/plugins'},picture:()=>({title:'ChatGPT › Plugins',rows:[{kind:'button',label:'+',focus:true},{kind:'item',label:'Add custom MCP server',focus:true}]})},
      {text:'名稱填「暮盤」，在「Server URL」貼上連線網址，驗證方式選「OAuth」。',copy:address(),picture:c=>({title:'Add custom MCP server',rows:[{kind:'field',label:'Name',value:siteName},{kind:'field',label:'Server URL',value:c.url,focus:true},{kind:'field',label:'Authentication',value:'OAuth',focus:true}]})},
      {text:'勾選「I understand and want to continue」，按「Create as a plugin」，再安裝這個外掛。',picture:()=>({title:'Add custom MCP server',rows:[{kind:'item',label:'☑ I understand and want to continue',focus:true},{kind:'button',label:'Create as a plugin',focus:true}]})},
      agree,
    ],after:'在對話框輸入 @，選「暮盤」後再問。每則訊息都要選一次。',notes:['看不到加入的按鈕，通常是方案或公司設定不支援。']},
  {id:'gemini',name:'Gemini',summary:'Google 的網頁版，加入後手機也能用',by:'login',plan:'Google 官方寫明的條件：滿 18 歲、人在美國、個人 Google 帳號、介面用英文，並打開「History」。其他地區的帳號不一定看得到加入的地方。',phone:'只能在網頁版加入，之後手機版也能用。',
    steps:[
      {text:'打開 Gemini 的設定，進入「Connected Apps」。',link:{label:'開啟 Gemini 的設定',url:'https://gemini.google.com/apps'},detail:'沒看到「Connected Apps」時，先點「Personal Intelligence」，再點「Connected Apps」。',picture:()=>({title:'Gemini › Settings',rows:[{kind:'item',label:'Personal Intelligence'},{kind:'item',label:'Connected Apps',focus:true}]})},
      {text:'在「Custom apps」按「Add a custom app」，貼上連線網址，按「Next」。',copy:address(),detail:'「Advanced features」裡的欄位不用填。',picture:c=>({title:'Custom apps',rows:[{kind:'button',label:'Add a custom app',focus:true},{kind:'field',label:'MCP server URL',value:c.url,focus:true},{kind:'item',label:'Advanced features'},{kind:'button',label:'Next',focus:true}]})},
      agree,
    ],after:'在對話框輸入 @，選剛加入的暮盤後再問。建立或修改東西時，Gemini 會先請你確認。',notes:['找不到「Custom apps」，代表 Google 還沒有對你的帳號開放。可以改接「Antigravity」，用的也是 Gemini。','出現「Account linking is required」時，按「Try again」再試一次。']},
  {id:'antigravity',name:'Antigravity',summary:'Google 在電腦上的 Gemini 工具',by:'login',plan:'個人 Google 帳號可以免費使用，每週有用量上限。官方沒有寫明開放哪些地區。',phone:'只能在電腦使用。',
    steps:[
      {text:'安裝 Antigravity CLI。已經裝過的，先在終端機執行 agy update 更新。',link:{label:'開啟 Antigravity 下載頁',url:'https://antigravity.google/download/'},detail:'較舊的版本登入時不會打開瀏覽器，要更新到 1.5.16 以上。'},
      {text:'在終端機執行這一行，把暮盤加進去。',copy:[{label:'指令',value:c=>`agy mcp add --type http ${serverName} ${c.url}`,block:true}]},
      {text:'輸入 agy 打開它，再輸入 /mcp，選標示「Auth Needed」的「mupan」，按 Enter，選「Authenticate」。',picture:()=>({title:'Antigravity › /mcp',rows:[{kind:'item',label:'mupan　[Auth Needed]',focus:true},{kind:'button',label:'Authenticate',focus:true}]})},
      agree,
      {text:'瀏覽器會顯示一段授權碼，複製後貼回終端機，按 Enter。'},
    ],after:'在 Antigravity 裡直接問。桌面版和命令列共用同一份設定，加入一次就好。',notes:['以前的 Gemini CLI 已經不提供個人帳號使用，Google 改用 Antigravity CLI。']},
  {id:'claude-code',name:'Claude Code',summary:'電腦的命令列',by:'login',plan:'能使用 Claude Code 的方案都可以。',phone:'只能在電腦使用。',
    steps:[
      {text:'在終端機執行這一行，把暮盤加進去。',copy:[{label:'指令',value:c=>`claude mcp add --transport http --scope user ${serverName} ${c.url}`,block:true}]},
      {text:'接著執行這一行登入，瀏覽器會自動打開。',copy:[{label:'指令',value:()=>`claude mcp login ${serverName}`,block:true}],detail:'也可以在 Claude Code 裡輸入 /mcp，選「mupan」登入。'},
      agree,
      {text:'執行這一行，確認狀態是已連線。',copy:[{label:'指令',value:()=>'claude mcp list',block:true}]},
    ],after:'打開 Claude Code 直接問。'},
  {id:'grok',name:'Grok',summary:'網頁版',by:'login',plan:'官方寫所有使用者都能用；企業版要由管理員先開通。',phone:'官方沒有說明，建議先在網頁加入。',
    steps:[
      {text:'打開 Grok 的連接器頁面，按「New Connector」，選「Custom」。',link:{label:'開啟 Grok 連接器',url:'https://grok.com/connectors'},picture:()=>({title:'Grok › Connectors',rows:[{kind:'button',label:'New Connector',focus:true},{kind:'item',label:'Custom',focus:true}]})},
      {text:'貼上連線網址，其他欄位保持原樣，繼續下一步。',copy:address(),picture:c=>({title:'Add MCP Server',rows:[{kind:'field',label:'Name',value:siteName},{kind:'field',label:'Server URL',value:c.url,focus:true}]})},
      agree,
    ],after:'開一個新對話，問到股票時 Grok 會自己使用暮盤。'},
  {id:'muse',name:'Muse',summary:'Meta 的 AI',by:'login',plan:'目前查到的開放地區沒有提到台灣。一般的 Meta AI 聊天還不能連自訂工具。',phone:'官方沒有說明。',
    steps:[
      {text:'使用 Muse Code 時，打開設定檔，加入這一段。',copy:[{label:'設定內容',value:c=>JSON.stringify({schema_version:1,mcp_servers:{[serverName]:{transport:'streamable_http',url:c.url,enabled:true}}},null,2),block:true}],detail:'設定檔在 ~/.config/muse/settings.json。已經有內容時，只加 mcp_servers 裡面那一段。'},
      {text:'執行這一行登入。',copy:[{label:'指令',value:()=>`muse mcp login ${serverName}`,block:true}]},
      agree,
    ],after:'在 Muse 裡直接問。',notes:['第一次連線如果顯示網站還沒有核准，請通知管理員核准後再連一次。']},
  {id:'local',name:'地端 AI',summary:'LM Studio 等，模型在自己的電腦跑',by:'key',plan:'要用能連遠端 MCP 的軟體，例如 LM Studio 0.3.17 以上。只裝 Ollama 不夠。',phone:'只能在電腦使用。',
    steps:[
      {text:'在 LM Studio 右側欄切到「Program」分頁，按「Install」→「Edit mcp.json」。',picture:()=>({title:'LM Studio › Program',rows:[{kind:'button',label:'Install',focus:true},{kind:'item',label:'Edit mcp.json',focus:true}]})},
      {text:'把內容換成這一段，存檔。',copy:[{label:'設定內容（已填好網址與金鑰）',value:localConfig,block:true}],detail:'檔案裡已經有其他工具時，只把「mupan」那一段加進 mcpServers。'},
      {text:'選一個支援工具的模型，開新對話。'},
    ],after:'第一次呼叫工具時，軟體可能會問你要不要允許。',notes:['小模型常會選錯工具或答錯，重要的數字請回網站核對。']},
  {id:'other',name:'其他 AI 軟體',summary:'能連遠端 MCP 的都可以',by:'key',plan:'要支援遠端 MCP（Streamable HTTP），並能自訂標頭。',phone:'看該軟體而定。',
    steps:[
      {text:'在軟體裡新增一個 MCP 伺服器，填入網址。',copy:address()},
      {text:'加一個標頭：名稱是 Authorization，內容是下面這一行。',copy:[{label:'標頭內容',value:c=>'Bearer '+c.key,block:true}]},
      {text:'用設定檔的軟體，可以直接貼這一段。',copy:[{label:'設定內容',value:localConfig,block:true}]},
    ],after:'開新對話直接問。',notes:['支援登入的軟體不需要金鑰：只填網址，會自動跳到暮盤登入。']},
]

export const guideOf=(id:string)=>guides.find(g=>g.id===id)

/** Things to try first, each within 查詢. */
export const tries=['幫我看台積電最近的法人買賣','今天錢往哪些產業流？','列出我的選股範本，並說明每個在選什麼','有哪些股票明天可能被處置？']

/** Why nothing has come in yet. */
export const troubles:Record<'login'|'key',string[]>={
  login:['網址有沒有貼完整，最後面要有 /mcp。','在暮盤的同意畫面有沒有按「同意並接上」。','AI 軟體的方案是不是支援自訂連線。','同意畫面說網站還沒有核准時，請等管理員核准後再連一次。'],
  key:['設定存檔後，有沒有重新開啟軟體或開新對話。','金鑰有沒有貼完整，前面要有 Bearer 和一個空格。','要先問一個會用到暮盤的問題，軟體才會連進來。','模型是不是支援使用工具。'],
}
