// 安裝導覽 (user, 2026-12-28): how each AI is connected, a step at a time.
// Where a service moves its buttons, this file alone changes. The steps follow
// the services' own documentation as read on 2026-12-28, those of the plugins
// (user, 2026-12-29) on 2026-12-29, and ChatGPT's as its pages stood on 2026-12-30.
import type {AIPlugin,AIPluginKind} from './ai-connections'

export type GuideContext = {url:string;key:string;plugin:AIPlugin}
export type GuidePicture = {title:string;rows:{kind:'field'|'button'|'item'|'text';label:string;value?:string;focus?:boolean}[]}
export type GuideStep = {text:string;detail?:string;link?:{label:string;url:string};download?:AIPluginKind;copy?:{label:string;value:(c:GuideContext)=>string;block?:boolean}[];picture?:(c:GuideContext)=>GuidePicture}
export type Guide = {id:string;name:string;summary:string
  /** How it is let in: by the member signing in here, or with a key. */
  by:'login'|'key'
  plan:string;phone:string
  /** What the bare connection is there, where the usual words do not fit. */
  about?:string
  steps:GuideStep[];after:string;notes?:string[]
  /** With the plugin instead of the bare connection, where the AI takes one. */
  plugin?:PluginGuide}
export type PluginGuide = {plan:string;phone:string;steps:GuideStep[];after:string;
  /** What to do about a newer version; `twice`: about the connection there is already. */
  renew:string;renewCopy?:string[];twice:string;notes?:string[]
  /** Where it does not run everywhere the connection does: the connection is then the one advised. */
  only?:string}
export type Way = 'plugin'|'mcp'

export const siteName='暮盤'
/** A command names a server without spaces or Chinese. */
export const serverName='mupan'

const agree:GuideStep={text:'瀏覽器會跳到暮盤。登入後勾選要給的權限，按「同意並接上」。',detail:'AI 軟體只會拿到這條連線，看不到你的帳號密碼。',
  picture:()=>({title:'暮盤',rows:[{kind:'text',label:'要讓這個 AI 使用你的暮盤帳號嗎？'},{kind:'item',label:'☑ 查詢'},{kind:'item',label:'☑ 建立、修改與執行'},{kind:'button',label:'同意並接上',focus:true}]})}
const address=(label='連線網址')=>[{label,value:(c:GuideContext)=>c.url}]

/** 外掛程式 and MCP in plain words, and side by side (user, 2026-12-29). */
export const wayWords={
  mcp:'MCP 就像一條線，把 AI 接到暮盤。接上以後，它查得到資料、也能幫你動手。它也讀得到暮盤的操作手冊，只是不一定會主動去翻，有時要你提醒一句「照暮盤的手冊做」。',
  plugin:'外掛程式是同一條線，再幫 AI 記住什麼時候該翻哪一份手冊。你只要說「幫我健檢 2330」，它就會自己去讀手冊，照著查、照著整理。手冊放在暮盤，隨時都是最新的。',
  choose:'不知道選哪個，就選外掛程式。用 ChatGPT，或你的 AI 不支援外掛程式，就選 MCP。之後想換，隨時都可以換。',
}
export const wayRows:{name:string;plugin:string;mcp:string}[]=[
  {name:'簡單說',plugin:'連線＋會自己翻手冊',mcp:'只有連線，手冊要提醒它看'},
  {name:'你要怎麼講',plugin:'「幫我健檢 2330」一句就夠',mcp:'多講一句：「照暮盤的手冊，幫我健檢 2330」'},
  {name:'回答的樣子',plugin:'照手冊，每次格式都差不多',mcp:'有讀手冊就一樣，沒讀就看它當下怎麼整理'},
  {name:'能做的事',plugin:'一樣，看你勾了哪些權限',mcp:'一樣，看你勾了哪些權限'},
  {name:'怎麼裝',plugin:'下載一個檔案再放進 AI，或貼兩行指令',mcp:'貼上一個網址'},
  {name:'要不要更新',plugin:'手冊會自動更新，平常不用管',mcp:'不用'},
  {name:'哪些 AI 能用',plugin:'Claude、Claude Code、Antigravity，還有 ChatGPT 的桌面版',mcp:'左邊這些，再加 ChatGPT 網頁版、Gemini、Grok、Muse、地端 AI'},
  {name:'帳號安全',plugin:'要登入暮盤並按同意，AI 拿不到你的密碼',mcp:'一樣要登入並按同意；地端 AI 改用金鑰'},
]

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
    ],after:'開一個新對話，直接問就可以。',
    plugin:{plan:'官方沒有寫明哪些個人方案可以上傳。看不到上傳的按鈕，就改用 MCP。Team、Enterprise 的擁有者可以關閉上傳。',phone:'在網頁或桌面版安裝一次，手機用同一個帳號就能用。',
      steps:[
        {text:'下載外掛程式，不用解壓縮。',download:'claude',detail:'如果電腦自動把它解壓縮成資料夾，請換一個瀏覽器再下載一次。'},
        {text:'打開 Claude 的外掛頁面，按「Add」，選「Upload plugin」，再選剛剛下載的檔案。',link:{label:'開啟 Claude 外掛頁面',url:'https://claude.ai/customize/plugins'},picture:()=>({title:'Claude › Plugins',rows:[{kind:'button',label:'Add',focus:true},{kind:'item',label:'Add marketplace'},{kind:'item',label:'Upload plugin',focus:true}]})},
        {text:'點開「暮盤」，在「Connectors」按「Connect」。',picture:()=>({title:'暮盤',rows:[{kind:'item',label:'Skills　4'},{kind:'item',label:'Connectors　mupan',focus:true},{kind:'button',label:'Connect',focus:true}]})},
        agree,
      ],after:'開一個新對話，直接說就可以。',renew:'手冊會自動更新，不用重裝。只有「AI 連線」頁寫著要重裝時，才需要重新下載、上傳一次。',twice:'先到 Claude 的連接器頁面移除原本的「暮盤」，免得同一組工具出現兩次。'}},
  {id:'chatgpt',name:'ChatGPT',summary:'網頁版、應用程式',by:'login',plan:'個人帳號的免費版就看得到加入的按鈕。Business 要由管理員建立；Enterprise、Edu 要看管理員有沒有開放。',phone:'在網頁版加入一次，應用程式用同一個帳號也能用。',
    about:'貼上網址，ChatGPT 就會自己建立一個叫「暮盤」的外掛程式，網頁版和應用程式都能用。操作手冊也讀得到，說「照暮盤的手冊做」就可以。',
    steps:[
      {text:'打開 ChatGPT 的外掛程式頁面，按右上角的「新增」，選「新增自訂 MCP 伺服器」。',detail:'之前上傳過外掛程式檔案的，先移除那一個「暮盤」，免得同一組工具出現兩次。英文介面的按鈕是「Add custom MCP server」。',link:{label:'開啟 ChatGPT 外掛程式頁面',url:'https://chatgpt.com/plugins'},picture:()=>({title:'ChatGPT › 外掛程式',rows:[{kind:'button',label:'新增',focus:true},{kind:'item',label:'建立外掛程式'},{kind:'item',label:'上傳外掛程式封存檔'},{kind:'item',label:'新增自訂 MCP 伺服器',focus:true}]})},
      {text:'名稱填「暮盤」，在「連線」貼上連線網址，「身分驗證」選「OAuth」。其他欄位不用填。',copy:address(),picture:c=>({title:'新增自訂 MCP 伺服器',rows:[{kind:'field',label:'名稱',value:siteName,focus:true},{kind:'field',label:'連線（伺服器 URL）',value:c.url,focus:true},{kind:'field',label:'身分驗證',value:'OAuth'}]})},
      {text:'勾選「我已瞭解並希望繼續」，按「建立為外掛程式」，再安裝這個外掛程式。',detail:'那段提醒是 ChatGPT 對每一個自訂連線都會顯示的。',picture:()=>({title:'新增自訂 MCP 伺服器',rows:[{kind:'item',label:'☑ 我已瞭解並希望繼續',focus:true},{kind:'button',label:'建立為外掛程式',focus:true}]})},
      agree,
    ],after:'在對話框輸入 @，選「暮盤」後再問。每則訊息都要選一次。想照固定格式整理，就加一句「照暮盤的手冊」。',notes:['如果還是顯示「僅限桌面版」，代表用到的是上傳檔案的那一個。移除它，再照上面的步驟做。','看不到加入的按鈕，通常是方案或公司設定不支援。'],
    plugin:{only:'這個檔案只能在 ChatGPT 的桌面版應用程式使用。網頁版讀得到內容，但會標示「僅限桌面版」，要你打開應用程式。這是 ChatGPT 的規定。',plan:'官方只寫「有開放時才看得到上傳」，沒有列出哪些個人方案。看不到就改用 MCP。',phone:'不能用，請改用 MCP。',
      steps:[
        {text:'下載外掛程式，不用解壓縮。',download:'chatgpt',detail:'如果電腦自動把它解壓縮成資料夾，請換一個瀏覽器再下載一次。'},
        {text:'打開 ChatGPT 的外掛程式頁面，按「新增」，選「上傳外掛程式封存檔」，再選剛剛下載的檔案。',detail:'英文介面的按鈕是「Add ZIP file」。',link:{label:'開啟 ChatGPT 外掛程式頁面',url:'https://chatgpt.com/plugins'},picture:()=>({title:'ChatGPT › 外掛程式',rows:[{kind:'button',label:'新增',focus:true},{kind:'item',label:'建立外掛程式'},{kind:'item',label:'上傳外掛程式封存檔',focus:true},{kind:'item',label:'新增自訂 MCP 伺服器'}]})},
        {text:'網頁版會標示「僅限桌面版」。照它的提示打開 ChatGPT 桌面版應用程式，在那裡點開「暮盤」安裝，出現連線的畫面時按下去。'},
        agree,
      ],after:'在 ChatGPT 桌面版應用程式的對話框輸入 @，選「暮盤」後再說。',renew:'手冊會自動更新，不用重裝。只有「AI 連線」頁寫著要重裝時，才需要重新下載、上傳一次。',twice:'先移除原本加入的「暮盤」，免得同一組工具出現兩次。'}},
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
    ],after:'在 Antigravity 裡直接問。桌面版和命令列共用同一份設定，加入一次就好。',notes:['以前的 Gemini CLI 已經不提供個人帳號使用，Google 改用 Antigravity CLI。'],
    plugin:{plan:'個人 Google 帳號可以免費使用，每週有用量上限。',phone:'只能在電腦使用。',
      steps:[
        {text:'安裝 Antigravity CLI。已經裝過的，先在終端機執行 agy update 更新。',link:{label:'開啟 Antigravity 下載頁',url:'https://antigravity.google/download/'}},
        {text:'下載外掛程式並解壓縮，會得到一個「mupan」資料夾。',download:'antigravity'},
        {text:'在終端機切換到放著「mupan」資料夾的位置，執行這一行。',copy:[{label:'指令',value:()=>'agy plugin install ./mupan',block:true}]},
        {text:'輸入 agy 打開它，再輸入 /mcp，選「mupan」，按 Enter，選「Authenticate」。',picture:()=>({title:'Antigravity › /mcp',rows:[{kind:'item',label:'mupan　[Auth Needed]',focus:true},{kind:'button',label:'Authenticate',focus:true}]})},
        agree,
        {text:'瀏覽器會顯示一段授權碼，複製後貼回終端機，按 Enter。'},
      ],after:'在 Antigravity 裡直接說。',renew:'手冊會自動更新，不用重裝。只有「AI 連線」頁寫著要重裝時，才需要重新下載，再執行一次安裝的指令。',twice:'先在 Antigravity 移除原本加入的「mupan」，免得同一組工具出現兩次。'}},
  {id:'claude-code',name:'Claude Code',summary:'電腦的命令列',by:'login',plan:'能使用 Claude Code 的方案都可以。',phone:'只能在電腦使用。',
    steps:[
      {text:'在終端機執行這一行，把暮盤加進去。',copy:[{label:'指令',value:c=>`claude mcp add --transport http --scope user ${serverName} ${c.url}`,block:true}]},
      {text:'接著執行這一行登入，瀏覽器會自動打開。',copy:[{label:'指令',value:()=>`claude mcp login ${serverName}`,block:true}],detail:'也可以在 Claude Code 裡輸入 /mcp，選「mupan」登入。'},
      agree,
      {text:'執行這一行，確認狀態是已連線。',copy:[{label:'指令',value:()=>'claude mcp list',block:true}]},
    ],after:'打開 Claude Code 直接問。',
    plugin:{plan:'能使用 Claude Code 的方案都可以。',phone:'只能在電腦使用。',
      steps:[
        {text:'在終端機執行這兩行，一次一行。',copy:[{label:'第一行',value:c=>'claude plugin marketplace add '+c.plugin.marketplace,block:true},{label:'第二行',value:c=>`claude plugin install ${c.plugin.name}@${c.plugin.name}`,block:true}]},
        {text:'打開 Claude Code，輸入 /mcp，選「plugin:mupan:mupan」登入。',picture:()=>({title:'Claude Code › /mcp',rows:[{kind:'item',label:'plugin:mupan:mupan',focus:true},{kind:'button',label:'Authenticate',focus:true}]})},
        agree,
      ],after:'在 Claude Code 裡直接說，也可以輸入 /mupan 挑一份手冊。',renew:'手冊會自動更新，不用重裝。只有「AI 連線」頁寫著要重裝時，才需要在終端機執行這兩行，再重新打開 Claude Code。',renewCopy:['claude plugin marketplace update mupan','claude plugin update mupan@mupan'],twice:'先執行 claude mcp remove mupan，免得同一組工具出現兩次。'}},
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

/** Why nothing has come in yet. */
export const troubles:Record<'login'|'key'|'plugin',string[]>={
  plugin:['外掛程式裝好之後，還要按一次連線並登入暮盤。','在暮盤的同意畫面有沒有按「同意並接上」。','安裝後有沒有重新打開軟體，或開一個新對話。','一直裝不起來，可以回上一步改用 MCP。'],
  login:['網址有沒有貼完整，最後面要有 /mcp。','在暮盤的同意畫面有沒有按「同意並接上」。','AI 軟體的方案是不是支援自訂連線。','同意畫面說網站還沒有核准時，請等管理員核准後再連一次。'],
  key:['設定存檔後，有沒有重新開啟軟體或開新對話。','金鑰有沒有貼完整，前面要有 Bearer 和一個空格。','要先問一個會用到暮盤的問題，軟體才會連進來。','模型是不是支援使用工具。'],
}
