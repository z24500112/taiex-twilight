-- Preserve evidence of the old mixed-source denominators before restoring the
-- exchange's dated issuance count. Never alter raw evidence or research runs.
CREATE TABLE share_denominator_repairs (
 symbol text NOT NULL,date date NOT NULL,old_issued bigint,old_source text,old_revision bigint,
 issued bigint NOT NULL,source text NOT NULL,evidence_revision bigint NOT NULL,
 revision bigint NOT NULL DEFAULT nextval('data_revision_seq'),repaired_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(symbol,date)
);
INSERT INTO share_denominator_repairs(symbol,date,old_issued,old_source,old_revision,issued,source,evidence_revision)
SELECT s.symbol,s.date,s.issued,s.source,s.revision,(r.payload->>'issued')::bigint,r.source,r.revision
FROM shares s JOIN raw_data r ON r.symbol=s.symbol AND r.date=s.date AND r.dataset='shares' AND r.source=s.source
WHERE s.source IN ('twse_official','tpex_official','tpex_emerging_official','tpex_psb_official') AND jsonb_typeof(r.payload->'issued')='number'
AND (r.payload->>'issued')::numeric>0 AND s.issued IS DISTINCT FROM (r.payload->>'issued')::bigint;
UPDATE shares s SET issued=r.issued,source=r.source,revision=r.revision FROM share_denominator_repairs r WHERE s.symbol=r.symbol AND s.date=r.date;
-- shares triggers invalidate dependent computations. Saved screening/backtest
-- snapshots and old signal revisions are deliberately retained.
