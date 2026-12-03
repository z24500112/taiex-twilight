-- FinMind's historical files are keyed by physical date. A Friday evening and
-- Saturday morning can belong to the same Monday session but are separate files.
CREATE TABLE finmind_minute_ticks (
    symbol text NOT NULL, physical_date date NOT NULL, contract text NOT NULL,
    trading_date date NOT NULL, session text NOT NULL, volumes jsonb NOT NULL,
    fetched_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(symbol, physical_date, contract, trading_date, session),
    CHECK (jsonb_typeof(volumes)='object' AND volumes<>'{}'::jsonb)
);

ALTER FUNCTION tx_tick_volume_matches(text,date,text,date) RENAME TO tx_exchange_tick_matches;
CREATE FUNCTION tx_tick_volume_matches(month text, day date, sess text, physical date)
RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT coalesce(tx_exchange_tick_matches(month,day,sess,physical), (
    SELECT t.volumes=coalesce((SELECT jsonb_object_agg(to_char(b.start_time AT TIME ZONE 'Asia/Taipei','YYYYMMDDHH24MI'),b.payload->'volume')
       FROM market_bars b WHERE b.product='TX' AND b.contract=month AND b.trading_date=day
       AND b.session=sess AND b.resolution='1' AND b.source_kind='official'
       AND b.start_time>=physical::timestamp AT TIME ZONE 'Asia/Taipei'
       AND b.start_time<(physical+1)::timestamp AT TIME ZONE 'Asia/Taipei'),'{}'::jsonb)
    FROM finmind_minute_ticks t WHERE t.symbol='TX' AND t.contract=month AND t.trading_date=day
    AND t.session=sess AND t.physical_date=physical))
$$;

ALTER FUNCTION stock_gap_volume_verified(text,date,text,timestamptz) RENAME TO stock_sample_volume_verified;
CREATE FUNCTION stock_gap_volume_verified(sym text, day date, sess text, gap_end timestamptz)
RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT coalesce((SELECT t.volumes=coalesce((SELECT jsonb_object_agg(to_char(o.minute AT TIME ZONE 'Asia/Taipei','YYYYMMDDHH24MI'),o.volume)
        FROM official_minutes o WHERE o.symbol=sym AND o.date=day AND o.session=sess),'{}'::jsonb)
    FROM finmind_minute_ticks t WHERE t.symbol=sym AND t.contract='' AND t.physical_date=day AND t.trading_date=day AND t.session=sess),
    stock_sample_volume_verified(sym,day,sess,gap_end))
$$;
