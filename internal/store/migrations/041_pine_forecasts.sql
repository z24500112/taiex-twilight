CREATE TABLE pine_forecasts (
    symbol text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('dividends','earnings')),
    event_id text NOT NULL,
    available_ms bigint NOT NULL,
    scheduled_ms bigint,
    currency text NOT NULL,
    fields jsonb NOT NULL,
    source text NOT NULL,
    cancelled boolean NOT NULL,
    PRIMARY KEY (symbol, kind, event_id, available_ms),
    CHECK (cancelled = (scheduled_ms IS NULL))
);
