package httpapi

import (
	"context"
	"testing"
	"time"

	"twstock/internal/valuation"
)

// seedCompanies gives TestSitePreview's stocks made-up profiles, reports,
// monthly revenue, dividends and surveys for 公司基本資料, 估值 and 估值圖表:
// 2330 grows and is surveyed, 2882 is a financial company without an
// operating profit, 2603 loses money, 1101 pays the same each year and has
// one large gain from outside its business. 3008 has nothing.
func seedCompanies(t *testing.T, f *recoveryFixture) {
	t.Helper()
	f.sql(t, `UPDATE instruments SET industry=v.industry FROM (VALUES('2330','半導體業'),('2882','金融保險業'),('2603','航運業'),('1101','水泥工業')) v(symbol,industry) WHERE instruments.symbol=v.symbol;
	INSERT INTO company_profiles(symbol,market,data_date,name,founded_on,listed_on,par_value,issued_shares,details,business,business_at)
	 SELECT symbol,market,current_date,name||'股份有限公司','1987-02-21','2000-01-01','新台幣 10元',10000000,
	  '{"english_name":"SAMPLE","chairman":"驗收甲","manager":"驗收乙","spokesman":"驗收丙","spokesman_title":"資深副總經理暨財務長","deputy":"驗收丁","phone":"02-0000-0000","address":"驗收市驗收區驗收路一段 1 號 10 樓之 2","tax_id":"00000000","website":"https://company.invalid/tw","transfer_agent":"驗收證券股務代理部","auditor":"驗收聯合會計師事務所","auditor_1":"驗收戊","auditor_2":"驗收己"}',
	  CASE WHEN symbol='2330' THEN '依客戶之訂單與其提供之產品設計說明，以從事製造與銷售示範產品。'||E'\n'||'前述產品之封裝與測試服務、電腦輔助設計技術服務。' ELSE '' END,CASE WHEN symbol='2330' THEN now() END
	 FROM instruments WHERE symbol IN ('2330','2882','2603','1101');
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockIndustryChain','2330',current_date,n::text,jsonb_build_object('industry',i,'sub_industry',p),1
	 FROM (VALUES(1,'驗收產業鏈','示範設計、組裝及製造'),(2,'驗收產業鏈','示範封裝'),(3,'驗收設備','示範零組件（含模組、管理系統與其他關鍵零組件）')) v(n,i,p);
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	WITH q AS (SELECT (date_trunc('month',g)+interval '1 month -1 day')::date AS day,row_number() OVER (ORDER BY g) AS n FROM generate_series('2019-03-01'::date,current_date-50,'3 months') g),
	 s(symbol,growth,margin) AS (VALUES('2330',0.03,0.35),('2882',0.005,0.25),('2603',0.0,-0.08),('1101',0.0,0.22)),
	 a AS (SELECT q.day,q.n,s.symbol,s.margin,80e6*(1+s.growth*q.n)*(1+0.06*sin(q.n*1.57)) AS revenue,max(q.n) OVER () AS last FROM q,s),
	 b AS (SELECT *,revenue*(margin+0.02*sin(n*0.9)) AS operating,CASE WHEN symbol='1101' AND n=last-1 THEN 45e6 ELSE revenue*0.02 END AS other FROM a),
	 c AS (SELECT *,(operating+other)*0.82 AS net FROM b)
	SELECT 'TaiwanStockFinancialStatements',symbol,day,type,jsonb_build_object('type',type,'value',round(value::numeric,2)),1 FROM c CROSS JOIN LATERAL (VALUES
	 ('Revenue',revenue),('GrossProfit',CASE WHEN symbol<>'2882' THEN operating+revenue*0.15 END),('OperatingIncome',CASE WHEN symbol<>'2882' THEN operating END),
	 ('PreTaxIncome',operating+other),('TAX',(operating+other)*0.18),('IncomeAfterTaxes',net),('EPS',net/1e7)) v(type,value) WHERE value IS NOT NULL
	UNION ALL SELECT 'TaiwanStockBalanceSheet',symbol,day,type,jsonb_build_object('type',type,'value',value),1 FROM c CROSS JOIN LATERAL (VALUES
	 ('EquityAttributableToOwnersOfParent',6e8+n*8e6),('Liabilities',CASE WHEN symbol='2603' THEN 2.4e9 ELSE 3e8 END),('TotalAssets',CASE WHEN symbol='2603' THEN 3e9 ELSE 9e8 END+n*8e6)) v(type,value)
	UNION ALL SELECT 'TaiwanStockCashFlowsStatement',symbol,day,'CashFlowsFromOperatingActivities',jsonb_build_object('type','CashFlowsFromOperatingActivities','value',
	 sum(net*0.9) OVER (PARTITION BY symbol,extract(year FROM day) ORDER BY day)),1 FROM c;
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	 SELECT 'TaiwanStockMonthRevenue',s,(g+interval '1 month')::date,'r',jsonb_build_object('revenue',round((27e6*(1+k*(extract(year FROM g)-2019+extract(month FROM g)/12.0)*4)*(1+0.12*sin(extract(month FROM g)*1.1+extract(year FROM g))))::numeric),
	  'revenue_year',extract(year FROM g)::int,'revenue_month',extract(month FROM g)::int),1
	 FROM generate_series('2019-01-01'::date,date_trunc('month',current_date)-interval '1 month','1 month') g,(VALUES('2330',0.03),('2882',0.005),('2603',0.0),('1101',0.0)) v(s,k);
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	 SELECT 'TaiwanStockPER',symbol,date,'r',jsonb_build_object('PER',15,'PBR',round((close/70)::numeric,2),'dividend_yield',CASE WHEN symbol='2603' THEN 0 ELSE round((400/close)::numeric,2) END),1
	 FROM prices WHERE symbol IN ('2330','2882','2603','1101') ON CONFLICT DO NOTHING;
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	 SELECT 'TaiwanStockDividend',s,make_date(y+1,7,10),'fy'||y,jsonb_build_object('year',(y-1911)||'年','CashEarningsDistribution',c,'CashStatutorySurplus',0,'StockEarningsDistribution',0,'StockStatutorySurplus',0,'AnnouncementDate',(y+1)||'-06-15'),1
	 FROM generate_series(2019,extract(year FROM current_date)::int-1) y,(VALUES('2330',5.0),('2882',2.0),('1101',4.0)) v(s,c);
	INSERT INTO consensus_estimates(news_id,symbol,published_at,kind,analysts,target,detail)
	 SELECT 900000+n,'2330',now()-(12-n)*interval '35 day'-interval '6 day','eps',20+n,120+n*6,jsonb_build_object('eps',(SELECT jsonb_agg(jsonb_build_object('year',y,'median',m,'prior',m-0.3,'high',m*1.2,'low',m*0.8,'mean',m) ORDER BY y)
	  FROM (SELECT y,round((14+n*0.3+(y-extract(year FROM current_date)::int)*3)::numeric,2) m FROM generate_series(extract(year FROM current_date)::int,extract(year FROM current_date)::int+2) y) x)) FROM generate_series(1,12) n
	 UNION ALL SELECT 910000+n,'2330',now()-(6-n)*interval '60 day'-interval '3 day','target',25,130+n*12,jsonb_build_object('target_prior',118+n*12,'target_high',170+n*12,'target_low',90+n*8,'ratings',jsonb_build_array(20,4,1)) FROM generate_series(1,6) n`)
	// The other stocks have a day without ratios; then every day's summary for
	// 快速選股 and the market list.
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	 SELECT 'TaiwanStockPER',symbol,date,'r','{}',1 FROM prices WHERE date>current_date-40 ON CONFLICT DO NOTHING`)
	if err := valuation.Sync(context.Background(), f.app.S, time.Now().Format(time.DateOnly), time.Minute); err != nil {
		t.Fatal(err)
	}
}
