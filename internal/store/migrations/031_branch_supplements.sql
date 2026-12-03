-- Original price-level reports supersede corroborated broker totals.
CREATE TABLE broker_branch_supplements (
 symbol text NOT NULL REFERENCES instruments(symbol), date date NOT NULL, url text NOT NULL,
 volume bigint NOT NULL CHECK(volume>0), amount bigint NOT NULL CHECK(amount>0),
 ticks jsonb NOT NULL, totals jsonb NOT NULL, levels jsonb NOT NULL, revision bigint NOT NULL,
 fetched_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(symbol,date)
);
ALTER VIEW effective_broker_branch_daily RENAME TO reported_broker_branch_daily;
CREATE VIEW effective_broker_branch_days AS
 SELECT d.symbol,d.date,d.revision,d.row_count,d.fetched_at,'FinMind'::text AS source FROM broker_branch_days d
 UNION ALL
 SELECT s.symbol,s.date,s.revision,jsonb_array_length(s.levels),s.fetched_at,'富邦分點日合計與盤後逐筆核對'
 FROM broker_branch_supplements s WHERE NOT EXISTS(
 SELECT 1 FROM broker_branch_days d WHERE (d.symbol,d.date)=(s.symbol,s.date));
CREATE VIEW effective_broker_branch_daily AS
 SELECT * FROM reported_broker_branch_daily
 UNION ALL
 SELECT s.symbol,s.date,v->>'id',v->>'name',(v->>'buy')::numeric,(v->>'sell')::numeric,s.revision
 FROM broker_branch_supplements s CROSS JOIN LATERAL jsonb_array_elements(s.totals) v
 WHERE NOT EXISTS(SELECT 1 FROM broker_branch_days d WHERE (d.symbol,d.date)=(s.symbol,s.date));
