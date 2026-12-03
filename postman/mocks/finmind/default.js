// Synthetic contract fixtures only. Never connect this mock to the production database.
const http = require('http');
const transient = new Map();
http.createServer((req,res) => {
 const url=new URL(req.url,'http://localhost'),q=url.searchParams,token=req.headers.authorization;
 const send=(status,msg,data=[])=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify({status,msg,data}));};
 if(token==='Bearer activity-test-token' && url.pathname==='/api/v4/data' && q.get('dataset')==='TaiwanStockStatisticsOfOrderBookAndTrade') {
  if(q.has('data_id')||q.has('end_date'))return send(400,'single date market-wide query required');
  const key='activity:'+q.get('start_date'),n=transient.get(key)||0;transient.set(key,n+1);
  if(n===0)return send(200,'success',[]);
  if(n===1){res.setHeader('Retry-After','1');return send(429,'rate limited');}
  const data=[];
  for(let i=0;i<=3240;i++) {
   if(n===2&&i===66)continue;
   const seconds=9*3600+i*5,Time=[Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(x=>String(x).padStart(2,'0')).join(':');
   data.push({date:q.get('start_date'),Time,TotalDealVolume:i*2,TotalDealMoney:i/10});
  }
  return send(200,'success',data);
 }
 // Recovery fixture: quota -> fresh snapshot -> unpublished -> partial -> complete.
 if(token==='Bearer recovery-test-token') {
  const key='recovery:'+url.pathname;
  const n=transient.get(key)||0;transient.set(key,n+1);
  if(url.pathname.endsWith('/taiwan_stock_tick_snapshot')) {
   if(n===0) {res.setHeader('Retry-After','1');return send(429,'rate limited');}
   return send(200,'success',[{stock_id:'001',date:'2026-11-17 11:04:00',open:100,high:110,low:90,close:101,total_volume:0}]);
  }
  if(url.pathname==='/api/v4/data' && q.get('dataset')==='TaiwanStockKBar') {
   if(n===0)return send(200,'success',[]);
   const data=[];
   for(let m=540;m<=810;m++) {
    if(n===1&&m>=595&&m<=663)continue;
    data.push({stock_id:'TAIEX',date:q.get('start_date'),minute:String(Math.floor(m/60)).padStart(2,'0')+':'+String(m%60).padStart(2,'0')+':00',open:100,high:101,low:99,close:100,volume:0});
   }
   return send(200,'success',data);
  }
 }
 if(q.has('token')) return send(400,'Token must only be a bearer header');
 if(!token || token==='Bearer invalid-test-token') return send(401,'invalid token');
 if(token==='Bearer permission-test-token') return send(403,'sponsor required');
 if(token==='Bearer quota-test-token') return send(402,'Requests reach the upper limit.');
 if(token==='Bearer profile-test-token') return send(403,'profile name phone address required');
 if(token==='Bearer malformed-test-token') {res.writeHead(200);return res.end('{broken');}
 if(token==='Bearer interrupted-test-token' && !transient.has(url.pathname)) {transient.set(url.pathname,true);return req.socket.destroy();}
 if(token==='Bearer timeout-test-token') {setTimeout(()=>send(200,'success'),250);return;}
 if(url.pathname==='/v2/user_info') {res.writeHead(200,{'Content-Type':'application/json'});return res.end(JSON.stringify({user_count:12,api_request_limit:6000}));}
 if(url.pathname.endsWith('/taiwan_stock_tick_snapshot')) return send(200,'success',[{stock_id:'0050',date:'2026-11-04 09:00:10',open:100,high:150,low:50,close:101,total_volume:12,total_amount:1212000,average_price:101,change_price:1,change_rate:1,volume_ratio:1.2,buy_price:100.9,sell_price:101,buy_volume:2,sell_volume:3}]);
 if(url.pathname.endsWith('/taiwan_stock_trading_daily_report_secid_agg')) {
  if(!q.get('data_id') || !q.get('securities_trader_id') || !q.get('start_date')) return send(400,'missing query');
  return send(200,'success',[{stock_id:q.get('data_id'),date:q.get('start_date'),securities_trader_id:q.get('securities_trader_id'),buy_volume:1000,sell_volume:500,buy_price:101,sell_price:102}]);
 }
 if(url.pathname.endsWith('/taiwan_stock_trading_daily_report')) {
  if(!q.get('date') || q.has('start_date') || !q.get('data_id')) return send(400,'date required');
  return send(200,'success',[{stock_id:q.get('data_id'),date:q.get('date'),securities_trader_id:'9a00',price:101,buy:1000,sell:500}]);
 }
 if(url.pathname!=='/api/v4/data') return send(404,'unknown endpoint');
 if(!q.get('dataset')) return send(400,'dataset required');
 if(q.get('data_id')==='EMPTY') return send(200,'success');
 if(q.get('dataset')==='TaiwanStockKBar') {
  if(q.has('end_date') || !q.get('start_date'))return send(400,'single day only');
  return send(200,'success',[{date:q.get('start_date'),stock_id:q.get('data_id'),minute:'09:00:00',open:100,high:102,low:99,close:101,volume:1.234}]);
 }
 return send(200,'success',[{date:q.get('start_date'),stock_id:q.get('data_id')||'0050',close:101}]);
}).listen(Number(process.env.PORT), "127.0.0.1");
