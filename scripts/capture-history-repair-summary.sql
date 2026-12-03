\set ON_ERROR_STOP on
SET statement_timeout='8min';
SELECT jsonb_pretty(jsonb_build_object(
 'generated_at',now(),
 'repairs',jsonb_build_array(
 jsonb_build_object('label','補建漏列的已終止興櫃股票','rows',(SELECT count(DISTINCT symbol) FROM instrument_events WHERE source='tpex-historical-master-audit'),'note','依官方初始登錄及終止公告補建；納入歷史股票池，避免只查現有名冊'),
 jsonb_build_object('label','補建歷史興櫃股票的日行情','rows',(SELECT count(*) FROM prices WHERE symbol IN(SELECT symbol FROM instrument_events WHERE source='tpex-historical-master-audit')),'note','包含暖機期間；逐股查詢正式歷史資料，不以終止後價格回填'),
 jsonb_build_object('label','補建歷史興櫃股票的其他資料','rows',(SELECT count(*) FROM dataset_records WHERE dataset<>'TaiwanStockPrice' AND symbol IN(SELECT symbol FROM instrument_events WHERE source='tpex-historical-master-audit')),'note','含週月行情、籌碼及財務科目；不代表每個欄位皆適用或完整'),
 jsonb_build_object('label','戰略新板歷史行情','rows',(SELECT count(*) FROM prices WHERE source='tpex_psb_official'),'note','逐日官方原始價量；無成交日期保留空價格，不造 K 棒'),
 jsonb_build_object('label','戰略新板歷史發行股數','rows',(SELECT count(*) FROM shares WHERE source='tpex_psb_official'),'note','僅新增有明確當日股數且未已有其他來源的日期'),
 jsonb_build_object('label','興櫃歷史有效發行股數','rows',(SELECT count(*) FROM shares WHERE source='tpex_emerging_official'),'note','使用當日官方發行股數表；含私募總發行股數，不以今日股數回填'),
 jsonb_build_object('label','上市櫃官方補回行情','rows',(SELECT count(*) FROM prices p WHERE p.source IN('twse_official','tpex_official') AND p.updated_at>=(SELECT created_at FROM jobs WHERE id=3430)),'note','只補缺漏，保留既有其他來源'),
 jsonb_build_object('label','興櫃官方補回行情','rows',(SELECT count(*) FROM prices WHERE source='tpex_emerging_official'),'note','保留一股等零股成交；最後成交價不當開盤，無效價量仍缺漏'),
 jsonb_build_object('label','上市櫃官方補回法人','rows',(SELECT count(*) FROM institutional i JOIN raw_data r ON r.source=i.source AND r.dataset='institutions' AND r.symbol=i.symbol AND r.date=i.date WHERE r.source IN('twse_official','tpex_official') AND r.fetched_at>=(SELECT created_at FROM jobs WHERE id=3430)),'note','必須有明確買進、賣出股數；未列入表內的股票不補零'),
 jsonb_build_object('label','官方明確零成交的主力推導紀錄','rows',(SELECT count(*) FROM effective_broker_daily WHERE confirmed_no_trades AND source LIKE 'derived:%official%'),'note','推導視圖，未新增虛構分點資料；原始股數、金額及筆數均須為零'),
 jsonb_build_object('label','2021 年第三季財報科目','rows',(SELECT count(*) FROM dataset_records WHERE dataset IN('TaiwanStockBalanceSheet','TaiwanStockCashFlowsStatement','TaiwanStockFinancialStatements') AND date='2021-09-30'),'note','補齊查詢起點的期別邊界；尚不等同公告時間證據'),
 jsonb_build_object('label','2021 年 10／11 月月行情','rows',(SELECT count(*) FROM dataset_records WHERE dataset='TaiwanStockMonthPrice' AND date IN('2021-10-01','2021-11-01')),'note','期間起點按月份對齊'),
 jsonb_build_object('label','2021 年 9／10 月營收','rows',(SELECT count(*) FROM dataset_records WHERE dataset='TaiwanStockMonthRevenue' AND date IN('2021-10-01','2021-11-01')),'note','來源以次月首日索引：2021/10/01、11/01；保留原營收年月'),
 jsonb_build_object('label','2026/11/06 股東持股分級','rows',(SELECT count(*) FROM dataset_records WHERE dataset='TaiwanStockHoldingSharesPer' AND date='2026-11-06'),'note','補齊最新已公布週資料'),
 jsonb_build_object('label','官方 ETF 掛牌日期','rows',(SELECT count(*) FROM instrument_events WHERE source IN('isin-etf-listing','twse-etf-historical-listing')),'note','包含已終止基金；已核對沒有掛牌前行情衝突，僅填原本空白的日期'),
 jsonb_build_object('label','歷史初始興櫃登錄日期','rows',(SELECT count(*) FROM instrument_events WHERE source='tpex-emerging-history-listing'),'note','依櫃買中心歷年登錄表核對；不把轉上市櫃日期誤作最初登錄日'),
 jsonb_build_object('label','已確認交易事件證據','rows',(SELECT count(*) FROM instrument_events WHERE source IN('twse-history-audit','twse-termination-suspension-audit','tpex-history-audit','official-history-reviewed','official-corporate-actions-reviewed','official-splits-reviewed','official-notice-mirror-reviewed','official-emerging-corporate-audit') OR (source='tpex-reduction' AND evidence->>'audit'='20261107')),'note','包含停復牌、減資、分割、面額變更與終止交易；相互重疊的公告分別保留，非缺日筆數。潤泰新 2023 年減資採經交叉核對的公告轉載，來源另行標明')
 ),
 'jobs',(SELECT jsonb_agg(t) FROM(SELECT id,kind,state,done,total,failed,message,params,report,created_at,updated_at FROM jobs WHERE id>=3425 ORDER BY id)t),
 'analysis_pending',(SELECT count(*) FROM analysis_refresh),
 'quality_pending',(SELECT count(*) FROM quality_refresh),
 'analysis_results',(SELECT jsonb_agg(t) FROM(SELECT evidence->>'algorithm_version' AS version,count(*) rows,count(DISTINCT symbol) symbols,min(date),max(date) FROM signals WHERE profile='finmind' AND created_at>=(SELECT created_at FROM jobs WHERE id=3425) GROUP BY 1)t),
 'core_counts',jsonb_build_object('prices',(SELECT count(*) FROM prices),'institutional',(SELECT count(*) FROM institutional),'shares',(SELECT count(*) FROM shares),'broker_daily',(SELECT count(*) FROM broker_daily)),
 'sources',jsonb_build_array(
 jsonb_build_object('label','證交所：每日行情','url','https://www.twse.com.tw/zh/trading/historical/mi-index.html'),
 jsonb_build_object('label','證交所：三大法人買賣股數','url','https://www.twse.com.tw/zh/trading/foreign/t86.html'),
 jsonb_build_object('label','櫃買：興櫃歷史發行股數','url','https://www.tpex.org.tw/www/zh-tw/emerging/dss005?date=2021%2F11%2F08&response=json'),
 jsonb_build_object('label','櫃買：興櫃每日價量','url','https://www.tpex.org.tw/www/zh-tw/emerging/des010?date=2024%2F05%2F29&response=json'),
 jsonb_build_object('label','櫃買：戰略新板歷史價量','url','https://www.tpex.org.tw/www/zh-tw/psb/stkQuote?date=2023%2F11%2F01&response=json'),
 jsonb_build_object('label','官方證券辨識碼與掛牌日期','url','https://isin.twse.com.tw/isin/C_public.jsp?strMode=2'),
 jsonb_build_object('label','櫃買中心：歷年興櫃登錄公司','url','https://www.tpex.org.tw/zh-tw/esb/listed/ipo.html'),
 jsonb_build_object('label','證交所：指數歷史交易日期，獨立核對五年日曆','url','https://www.twse.com.tw/zh/indices/taiex/mi-5min-hist.html'),
 jsonb_build_object('label','櫃買中心：乂迪生終止興櫃官方公告','url','https://www.tpex.org.tw/storage/eb_data/11203/11200012791.html'),
 jsonb_build_object('label','00793B 官方終止交易公告','url','https://www.tpex.org.tw/storage/eb_data/11508/11500053401.html'),
 jsonb_build_object('label','00847B 官方終止交易公告','url','https://www.tpex.org.tw/storage/eb_data/11508/11500053691.html')
 )
));
