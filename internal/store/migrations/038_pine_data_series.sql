CREATE TABLE pine_data_series (
    id bigserial PRIMARY KEY,
    function_name text NOT NULL,
    symbol text NOT NULL,
    field text NOT NULL,
    period text NOT NULL DEFAULT '',
    unit text NOT NULL,
    source text NOT NULL,
    revision bigint NOT NULL DEFAULT 0,
    digest bytea NOT NULL DEFAULT '',
    UNIQUE(function_name, symbol, field, period)
);

CREATE TABLE pine_observations (
    series_id bigint NOT NULL REFERENCES pine_data_series(id) ON DELETE CASCADE,
    effective_ms bigint NOT NULL,
    available_ms bigint NOT NULL,
    revision bigint NOT NULL,
    value double precision NOT NULL,
    PRIMARY KEY(series_id, effective_ms, revision)
);
