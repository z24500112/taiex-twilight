-- 企業行動檢查（使用者 2026-12-27：「要修正到程式裡避免以後再發生一樣的問題」）。
-- 減資資料來自證交所與櫃買中心的「減資恢復買賣參考價格」清單，清單漏掉的，來源就沒有（華冠 8101，2024 年）。
-- 每天拿恢復買賣當天的參考價、停牌前的收盤價和發行股數互相核對：對得上就補登減資，對不上的列給管理員看。
CREATE TABLE share_action_checks(
  symbol text NOT NULL REFERENCES instruments(symbol),
  date date NOT NULL,              -- 恢復買賣的日子
  status text NOT NULL CHECK(status IN('recorded','review','dismissed')),
  previous_date date NOT NULL,     -- 停牌前最後交易日
  close numeric NOT NULL,          -- 那天的收盤價
  reference numeric NOT NULL,      -- 恢復買賣的參考價
  counted date,                    -- 發行股數改變的日子
  issued_before bigint,
  issued_after bigint,
  reason text NOT NULL DEFAULT '', -- 補登的減資原因
  found_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by bigint REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY(symbol,date)
);
CREATE INDEX share_action_checks_status ON share_action_checks(status,date DESC);
-- 每檔股票檢查到哪一天；version 改了就從頭再查一次。
CREATE TABLE share_action_scans(
  symbol text PRIMARY KEY REFERENCES instruments(symbol),
  through date NOT NULL,
  version int NOT NULL,
  scanned_at timestamptz NOT NULL DEFAULT now()
);
-- 華冠那一筆已由前一個遷移補登，也列在檢查結果裡。
INSERT INTO share_action_checks(symbol,date,status,previous_date,close,reference,counted,issued_before,issued_after,reason)
SELECT '8101','2024-11-19','recorded','2024-08-21',1.9,9.5,'2024-09-13',72831078,14566216,'Making up losses'
WHERE EXISTS(SELECT 1 FROM dataset_records WHERE dataset='TaiwanStockCapitalReductionReferencePrice' AND symbol='8101' AND date='2024-11-19' AND payload ? 'evidence');
