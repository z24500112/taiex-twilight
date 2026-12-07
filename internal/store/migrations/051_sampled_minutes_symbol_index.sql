-- Minute candles and their earlier-day lookup read one stock across up to 91
-- daily partitions. The primary key leads with the date, so each partition
-- (about a million rows) was scanned in full for one symbol.
CREATE INDEX IF NOT EXISTS sampled_minutes_symbol_date ON sampled_minutes (symbol, date, minute);
