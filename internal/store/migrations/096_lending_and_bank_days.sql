-- 借券成交改用證交所「歷史借券成交明細」（上市、上櫃都在內）：FinMind 會把同一天內容相同的紀錄當成
-- 重複刪掉（2106 在 2024-06-18 官方 112 張，只剩 14 張）。lending_days 是整份明細核對過筆數與張數的
-- 日子；那天明細裡沒有的股票就是沒有借券成交（使用者 2026-12-30）。
CREATE TABLE lending_days(
  date date PRIMARY KEY,
  trades integer NOT NULL,
  lots bigint NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE lending_lots(
  symbol text NOT NULL,
  date date NOT NULL REFERENCES lending_days(date) ON DELETE CASCADE,
  lots bigint NOT NULL,
  PRIMARY KEY(symbol,date)
);
CREATE INDEX lending_lots_date_idx ON lending_lots(date);
-- 八大行庫買賣超用完整的券商分點明細補過的日子。missing 是當天有成交、卻還沒有完整分點明細的股票數：
-- 無法證明有沒有行庫買賣，仍算缺資料，等明細補上再核對。
CREATE TABLE bank_days(
  date date PRIMARY KEY,
  filled integer NOT NULL,
  missing integer NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now()
);
