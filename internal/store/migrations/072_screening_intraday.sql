-- A live 快速選股 (今天盤中) reads today's quotes for its 盤中價 fields:
-- intraday marks such a run and data_time is the time its quotes reached.
-- Runs on official data keep false and NULL (intraday-fields-v1).
ALTER TABLE screening_runs ADD COLUMN intraday boolean NOT NULL DEFAULT false;
ALTER TABLE screening_runs ADD COLUMN data_time timestamptz;
