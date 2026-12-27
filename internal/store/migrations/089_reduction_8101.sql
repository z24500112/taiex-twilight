-- 華冠（8101）的減資沒有列在證交所「減資恢復買賣參考價格」（TWTAUU），FinMind 的減資資料也就沒有
-- （2026-12-27 逐年查過 2022～2025 年）。這檔股票因會計師意見從 2024-08-22 起停止買賣，減資彌補虧損
-- 並全面換發新股後，2024-11-19 恢復買賣。依據都在本站已有的證交所資料裡：
--   發行股數 2024-09-13 從 72,831,078 變成 14,566,216，每 1,000 股剩 200 股；
--   停止買賣前收盤 1.90 元，恢復買賣當天的參考價 9.50 元（漲停 10.45、跌停 8.55），剛好 5 倍；
--   2024 年第三季普通股股本 145,662,000 元，前一季是 728,311,000 元。
-- 來源日後若有同一天的紀錄，匯入時會取代這一筆。
INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
SELECT 'TaiwanStockCapitalReductionReferencePrice','8101','2024-11-19','0',
  '{"date":"2024-11-19","stock_id":"8101","ClosingPriceonTheLastTradingDay":1.9,"PostReductionReferencePrice":9.5,"LimitUp":10.45,"LimitDown":8.55,"OpeningReferencePrice":9.5,"ExrightReferencePrice":-1,"ReasonforCapitalReduction":"Making up losses","evidence":"TWSE issued shares 2024-09-13, reference price 2024-11-19"}'::jsonb,
  (extract(epoch FROM now())*1000000)::bigint
WHERE EXISTS(SELECT 1 FROM prices WHERE symbol='8101' AND date='2024-11-19')
  AND NOT EXISTS(SELECT 1 FROM dataset_records WHERE dataset='TaiwanStockCapitalReductionReferencePrice' AND symbol='8101' AND date='2024-11-19');
