-- An official minute file prints no bar for a minute without trades. Without
-- intraday snapshots or an exchange tape, such a quiet minute is unknown, and
-- the 5/15-minute candles that contain it lose their volume. Each saved file
-- is checked once for quiet minutes that nothing certifies; the FinMind tape
-- fetched for them is kept in finmind_minute_ticks. next_check is NULL once
-- the answer is final, and a file downloaded again is checked again.
CREATE TABLE IF NOT EXISTS minute_evidence_checks (
    symbol text NOT NULL,
    date date NOT NULL,
    status text NOT NULL,
    message text NOT NULL DEFAULT '',
    checked_at timestamptz NOT NULL DEFAULT now(),
    next_check timestamptz,
    PRIMARY KEY (symbol, date)
);
CREATE INDEX IF NOT EXISTS minute_evidence_checks_due ON minute_evidence_checks (next_check) WHERE next_check IS NOT NULL;
