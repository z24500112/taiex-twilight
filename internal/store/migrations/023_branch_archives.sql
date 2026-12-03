-- Keep complete source responses without billions of repeated price-level JSON rows.
-- Revisions are immutable; broker_branch_days points at the current validated day.
CREATE TABLE broker_branch_archives (
 symbol text NOT NULL REFERENCES instruments(symbol), date date NOT NULL,
 revision bigint NOT NULL, payload_gzip bytea NOT NULL, sha256 text NOT NULL,
 totals jsonb NOT NULL CHECK(jsonb_typeof(totals)='array'),
 row_count integer NOT NULL CHECK(row_count>0),
 fetched_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(symbol,date,revision)
);
CREATE VIEW effective_broker_branch_daily AS
 SELECT b.* FROM broker_branch_daily b JOIN broker_branch_days d USING(symbol,date)
 WHERE b.revision=d.revision
 UNION ALL
 SELECT a.symbol,a.date,v->>0 AS branch_id,v->>1 AS name,
 (v->>2)::numeric AS buy,(v->>3)::numeric AS sell,a.revision
 FROM broker_branch_archives a JOIN broker_branch_days d USING(symbol,date,revision)
 CROSS JOIN LATERAL jsonb_array_elements(a.totals)v
 WHERE NOT EXISTS(SELECT 1 FROM broker_branch_daily b WHERE b.symbol=a.symbol AND b.date=a.date AND b.revision=a.revision);
