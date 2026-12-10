-- MOPS reports the active ETFs' quarterly holdings apart (t78sb39_q4) from
-- the passive ones' (t78sb04_q2): imports and rows keep which report they
-- come from.
ALTER TABLE etf_quarter_imports ADD COLUMN report text NOT NULL DEFAULT 'passive';
ALTER TABLE etf_quarter_imports DROP CONSTRAINT etf_quarter_imports_pkey, ADD PRIMARY KEY (quarter_end, report);
ALTER TABLE etf_quarter_holdings ADD COLUMN report text NOT NULL DEFAULT 'passive';
