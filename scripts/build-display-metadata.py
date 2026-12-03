"""Generate reviewed dataset display metadata from official schema definitions.
Raw provider IDs are keys only, never labels. Official schema comments are reviewed below.
"""
import json, re
from pathlib import Path
root = Path(__file__).resolve().parents[1]
docs = json.loads((root/'reports/official-dataset-definitions.json').read_text(encoding='utf8'))
catalog = json.loads((root/'internal/provider/catalog_metadata.json').read_text(encoding='utf8'))
for ds in re.findall(r'ID: "(Taiwan\w+)"', (root/'internal/provider/catalog.go').read_text(encoding='utf8')):
    catalog.setdefault(ds,{'columns':''})
common = dict(date='資料日期', stock_id='股票代號', stock_name='股票名稱', type='資料類型', name='名稱', value='數值', origin_name='中文原始科目', buy='買進數量', sell='賣出數量', open='開盤價', high='最高價', max='最高價', low='最低價', min='最低價', close='收盤價', price='價格', volume='成交量', Trading_Volume='成交股數', Trading_money='成交金額', Trading_turnover='成交筆數', spread='漲跌價差', trading_volume='成交股數', trading_money='成交金額', trading_turnover='成交筆數', securities_trader_id='券商分點代號', securities_trader='券商分點名稱', year='年度', update_date='更新日期', minute='成交分鐘', Time='成交時間', time='時間', description='說明', source='資料來源', url='來源連結', link='來源連結', title='新聞標題')
overrides = {
 'TaiwanStockInstitutionalInvestorsBuySell':dict(name='法人類別',buy='買進股數',sell='賣出股數'),
 'TaiwanStockTotalInstitutionalInvestors':dict(name='法人類別',buy='買進金額',sell='賣出金額'),
 'TaiwanStockTotalMarginPurchaseShortSale':dict(name='融資融券項目',TodayBalance='今日餘額',YesBalance='昨日餘額',Return='償還數量／金額'),
 'TaiwanStockInfo':dict(type='交易市場',industry_category='產業類別'),
 'TaiwanStockPER':dict(PER='本益比',PBR='股價淨值比',dividend_yield='現金殖利率'),
 'TaiwanStockPriceTick':dict(TickType='內外盤別'),
 'TaiwanStockSecuritiesLending':dict(transaction_type='借券交易類型'),
 'TaiwanStockBlockTrade':dict(trade_type='鉅額交易類型'),
 'TaiwanStockBlockTradingDailyReport':dict(trade_type='鉅額交易類型'),
 'TaiwanStockHoldingSharesPer':dict(HoldingSharesLevel='持股級距',people='持有人數',unit='持有股數',percent='持股比例'),
}
overrides['TaiwanStockCapitalReductionReferencePrice']=dict(ClosingPriceonTheLastTradingDay='減資前最後交易日收盤價',PostReductionReferencePrice='減資後參考價',LimitUp='漲停價',LimitDown='跌停價',OpeningReferencePrice='開盤競價基準',ExrightReferencePrice='除權參考價',ReasonforCapitalReduction='減資原因')
overrides['TaiwanStockActiveETFHoldingChange']=dict(row='持股異動明細')
for ds in ['TaiwanStockPrice','TaiwanStockPriceAdj','TaiwanStockWeekPrice','TaiwanStockMonthPrice']:
 overrides.setdefault(ds,{}).update(spread='漲跌價差')
overrides['TaiwanStockMarketValueWeight']=dict(type='交易市場')
overrides['TaiwanStockAfterHoursFixedPriceTrading']=dict(market='交易市場',price='盤後定價成交價',unfilled_buy_volume='未成交買量',unfilled_sell_volume='未成交賣量',volume='成交量')
overrides['TaiwanStockDividend']=dict(CashEarningsDistribution='盈餘配發現金股利',CashStatutorySurplus='公積配發現金股利',StockEarningsDistribution='盈餘轉增資配股',StockStatutorySurplus='公積轉增資配股')
overrides['TaiwanStockBrokerDailyConcentration']=dict(top_buy_volume='前段買超分點淨買超股數合計',top_sell_volume='前段賣超分點淨賣超股數合計')
overrides['TaiwanStockSecuritiesLending'].update(original_return_date='約定還券日期')
overrides['TaiwanStockGovernmentBankBuySell']=dict(sell_amount='賣出金額')
overrides['TaiwanStockBlockTrade'].update(trade_type='鉅額交易類型')
overrides['TaiwanStockKBar']=dict(minute='成交分鐘')
financial = ['TaiwanStockFinancialStatements','TaiwanStockBalanceSheet','TaiwanStockCashFlowsStatement']
for d in financial: overrides[d]=dict(type='財報科目',origin_name='財報原始中文科目',value='金額／每股盈餘',date='報表期末日（非公告日）')
enums = {
 'institution':{'Foreign_Investor':'外資','Foreign_Dealer_Self':'外資自營商','Investment_Trust':'投信','Dealer':'自營商（合併）','Dealer_self':'自營商自行買賣','Dealer_Hedging':'自營商避險','ForeignInvestor':'外資','InvestmentTrust':'投信','DealerSelf':'自營商自行買賣','DealerHedging':'自營商避險'},
 'market':{'twse':'上市','tpex':'上櫃','emerging':'興櫃','sii':'上市','otc':'上櫃','rotc':'興櫃'},
 'asset':{'stock':'股票','bond':'債券','futures':'期貨','future':'期貨','option':'選擇權','cash':'現金','etf':'指數股票型基金','repo':'附買回交易','other':'其他資產'},
 'currency':{'TWD':'新台幣','NTD':'新台幣','USD':'美元','JPY':'日圓','HKD':'港幣','CNY':'人民幣','CNH':'離岸人民幣','EUR':'歐元','GBP':'英鎊','AUD':'澳幣','CHF':'瑞士法郎','SGD':'新加坡幣'},
}
identifier = {'stock_id','securities_trader_id','component_stock_id','stock_code','symbol','bank_id'}
names = {'stock_name','component_stock_name','securities_trader','bank_name','title','link','url'}
out={}
for ds,meta in catalog.items():
 fields={}
 for block in docs.get(ds,[]):
  for key,typ,comment in re.findall(r'^\s*(\w+)\s*:\s*(\w+)\s*,?\s*#\s*(.+)$',block,re.M):
   label=re.split(r'[（(]',comment)[0].strip()
   # Only Chinese labels; English schema notes are internal documentation.
   if re.search(r'[\u4e00-\u9fff]',label):
    label=re.sub(r'ETF','指數股票型基金',label).replace('EPS','每股盈餘').replace('OHLC','開高低收')
    label=re.sub(r'\b[A-Za-z_][A-Za-z_0-9]*\b','',label).strip(' 、：:／/，,')
    fields[key]={'label':label,'description':label,'kind':'number' if typ.startswith(('int','float')) else 'text'}
 for key in re.findall(r'(\w+)(?:\s*\([^)]*\))?(?:,|$)',meta['columns']):
  if key not in fields and key in common:fields[key]={'label':common[key],'description':common[key],'kind':'text'}
 for key,label in overrides.get(ds,{}).items():fields.setdefault(key,{}).update(label=label,description=label)
 for key,field in fields.items():
  field.setdefault('kind','text')
  if key in identifier or key=='phone':field['kind']='identifier'
  if key in names:field['kind']='name'
  if key in ['link','url']:field['kind']='link'
  if key.lower().endswith('date') or key in ['date','Time','time','minute','create_time','period_start','period_end','AnnouncementTime']:field['kind']='date'
  if key in ['buy','sell','value','price','open','max','min','high','low','close','volume','Trading_Volume','Trading_money','Trading_turnover','trading_volume','trading_money','spread']:field['kind']='number'
  unit=''
  if ds in financial and key=='value':unit='元；每股盈餘為元／股'
  elif ds in ['TaiwanStockInstitutionalInvestorsBuySell','TaiwanStockTradingDailyReport'] and key in ['buy','sell']:unit='股'
  elif ds=='TaiwanStockTotalInstitutionalInvestors' and key in ['buy','sell']:unit='元'
  elif ds=='TaiwanStockMarginPurchaseShortSale' and key not in ['date','stock_id','Note']:unit='張'
  elif key in ['PER','PBR']:unit='倍'
  elif key in ['percent','weight','weight_per','dividend_yield','trading_money_pct','ForeignInvestmentSharesRatio','ForeignInvestmentRemainingRatio','MarginPurchaseMaintainRatio','ShortSaleMaintainRatio','MarginShortSaleMaintainRatio','TotalExchangeMarginMaintenance']:unit='百分點'
  elif key in ['Trading_Volume','trading_volume','NumberOfSharesIssued','ForeignInvestmentShares','ForeignInvestmentRemainingShares','top_buy_volume','top_sell_volume','buy_volume','sell_volume','unit']:unit='股'
  elif key in ['open','high','low','max','min','close','spread','deal_price','price','Trading_money','trading_money','market_value','revenue','buy_price','sell_price']:unit='元'
  elif key=='people':unit='人'
  if ds in ['TaiwanStockTotalReturnIndex','TaiwanStockEvery5SecondsIndex'] and key=='price':unit='指數點'
  if ds=='TaiwanStockKBar' or ds=='TaiwanStockPriceTick':
   if key=='volume':unit='張（興櫃為股）'
  if ds=='TaiwanStockAfterHoursFixedPriceTrading' and key in ['volume','buy','sell','buy_volume','sell_volume']:unit='張（外幣基金依交易單位）'
  if ds.startswith('TaiwanStockActiveETFHolding') and key in ['shares','shares_diff','change_shares']:unit='股；債券為面額，期貨為口數'
  if ds.startswith('TaiwanStockActiveETFHolding') and key=='market_value':unit='來源幣別元'
  if unit:field['unit']=unit
  if ds in ['TaiwanStockInstitutionalInvestorsBuySell','TaiwanStockTotalInstitutionalInvestors'] and key=='name':field.update(kind='enum',values=enums['institution'],description='外資、自營商依來源當日市場分類。上市自二〇一七年十二月十八日、上櫃自二〇一八年一月十五日起外資與外資自營商分列；更早資料沿用當時合併口徑。')
  if (ds in ['TaiwanStockInfo','TaiwanStockActiveETFInfo','TaiwanStockMarketValueWeight'] and key=='type') or key=='market':field.update(kind='enum',values=enums['market'])
  if key=='currency':field.update(kind='enum',values=enums['currency'])
  if key=='asset_type':field.update(kind='enum',values=enums['asset'])
  if key=='TickType':field.update(kind='enum',values={'0':'無法判定內外盤','1':'外盤（主動買進）','2':'內盤（主動賣出）'})
  if key=='category' and ds=='TaiwanStockActiveETFInfo':field.update(kind='enum',values={'domestic':'國內型','foreign':'海外型','international':'海外型'})
  if key=='country':field.update(kind='enum',values={'Taiwan':'台灣','China':'中國','Hong Kong':'香港','USA':'美國','Japan':'日本'})
  if key=='InternationalCode':field['kind']='identifier'
  if key=='name' and ds=='TaiwanStockTotalMarginPurchaseShortSale':field.update(kind='enum',values={'MarginPurchase':'融資股數','MarginPurchaseMoney':'融資金額','ShortSale':'融券股數'})
  if key=='name' and ds=='TaiwanStockTotalInstitutionalInvestors':field['values']['total']='法人合計'
  if key=='InvestorBorrowingFeeRate' or key=='fee_rate':field['unit']='百分點'
  if key=='InvestorBorrowedShares':field['unit']='股'
  if key=='HoldingSharesLevel':field.update(kind='holding_range')
  if ds in financial and key in ['type','origin_name']:field.update(kind='financial')
  if key=='top_k':field.update(label='買超／賣超分點數',description='各取前幾大淨買超與淨賣超分點',unit='家')
  if key in ['Trading_turnover','trading_turnover'] or key in ['TotalBuyOrder','TotalSellOrder','TotalDealOrder']:field['unit']='筆'
  if key=='TAIEX':field['unit']='指數點'
  if key=='rank':field['unit']='名'
  if key=='disposition_cnt':field['unit']='次'
  if key=='stock_count':field['unit']='檔'
  if ds=='TaiwanStockPriceLimit' and key in ['reference_price','limit_up','limit_down']:field['unit']='元'
  if ds=='TaiwanStockDayTrading':
   if key=='Volume':field['unit']='股'
   if key in ['BuyAmount','SellAmount']:field['unit']='元'
  if ds=='TaiwanStockShareholding' and 'Ratio' in key:field['unit']='百分點'
  if ds=='TaiwanStockAfterHoursFixedPriceTrading' and key in ['unfilled_buy_volume','unfilled_sell_volume']:field['unit']='張（外幣基金依交易單位）'
  if ds=='TaiwanStockMarginMaintenance':
   field['unit']={'margin_balance':'張','margin_cost':'元','margin_ratio':'比例小數','margin_maintenance':'百分點'}.get(key,field.get('unit',''))
  if ds=='TaiwanStockSecuritiesLending':
   if key=='volume':field['unit']='股'
   if key=='original_lending_period':field['unit']='天'
  if ds in ['TaiwanDailyShortSaleBalances','TaiwanStockLoanCollateralBalance'] and field['kind']=='number':field['unit']='股'
  if ds=='TaiwanDailyShortSaleBalances':
   prefix='融券' if key.startswith('MarginShortSales') else '借券賣出' if key.startswith('SBLShortSales') else ''
   field['label']=prefix+field['label'];field['description']=field['label']
  if ds=='TaiwanStockGovernmentBankBuySell':
   if key in ['buy','sell']:field['unit']='股'
   if key in ['buy_amount','sell_amount']:field['unit']='元'
  if ds=='TaiwanStockBlockTrade' and key=='volume':field['unit']='股'
  if ds in ['TaiwanStockBlockTradingDailyReport','TaiwanStockActiveETFHoldingChange'] and key in ['buy','sell']:field['unit']='股'
  if ds in ['TaiwanStockCapitalReductionReferencePrice','TaiwanStockDividendResult','TaiwanStockSplitPrice','TaiwanStockParValueChange'] and field['kind']=='number':field['unit']='元'
  if ds=='TaiwanStockCapitalReductionReferencePrice' and key not in ['date','stock_id','stock_name','ReasonforCapitalReduction']:field.update(kind='number',unit='元')
  if ds=='TaiwanStockDividendResult' and key=='stock_or_cache_dividend':field.update(kind='text',unit='',label='除權息類別')
  if ds=='TaiwanStockDividend' and field['kind']=='number':
   if key in ['RatioOfEmployeeStockDividendOfTotal','RatioOfEmployeeStockDividend','CashIncreaseSubscriptionRate']:field['unit']='百分點'
   elif key in ['TotalEmployeeStockDividend','TotalNumberOfCashCapitalIncrease','ParticipateDistributionOfTotalShares']:field['unit']='股'
   else:field['unit']='元'
  if ds=='TaiwanStockMonthRevenue' and key in ['revenue_month','revenue_year']:field['kind']='text'
 out[ds]={'fields':fields,'reviewed_at':'2026-11-06'}
# Chinese financial labels carried by actual imported records; never override a row's origin_name.
sample_path=root/'reports/dataset-ui-samples.json'
if sample_path.exists():
 for record in json.loads(sample_path.read_text(encoding='utf-8-sig')):
  ds=record['dataset'];r=record['payload']
  if ds in financial and re.search(r'[\u4e00-\u9fff]',r.get('origin_name','')):
   out[ds]['fields']['type'].setdefault('values',{})[r['type']]=r['origin_name']
(root/'internal/provider/display_metadata.json').write_text(json.dumps(out,ensure_ascii=False,indent=2)+'\n',encoding='utf8')
unknown=[]
for ds,m in catalog.items():
 for k in re.findall(r'(\w+)(?:\s*\([^)]*\))?(?:,|$)',m['columns']):
  if k not in out[ds]['fields']:unknown.append((ds,k))
print('datasets',len(out),'fields',sum(len(x['fields']) for x in out.values()),'unmapped',unknown)
