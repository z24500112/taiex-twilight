-- Exchange outright trades and all-session daily totals have different scopes.
CREATE TABLE tx_tick_archives (
    trading_date date PRIMARY KEY, sha256 text, fetched_at timestamptz,
    next_check timestamptz NOT NULL, last_error text NOT NULL DEFAULT ''
);
CREATE TABLE tx_tick_sessions (
    trading_date date NOT NULL REFERENCES tx_tick_archives ON DELETE CASCADE,
    contract text NOT NULL, session text NOT NULL, volumes jsonb NOT NULL,
    PRIMARY KEY(trading_date, contract, session)
);
-- NULL means no independent evidence. Compare every minute, not only a sum.
CREATE FUNCTION tx_tick_volume_matches(month text, day date, sess text, physical date)
RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT (SELECT coalesce(jsonb_object_agg(k,v),'{}') FROM jsonb_each(a.volumes) x(k,v)
         WHERE physical IS NULL OR left(k,8)=to_char(physical,'YYYYMMDD')) =
        (SELECT coalesce(jsonb_object_agg(to_char(start_time AT TIME ZONE 'Asia/Taipei','YYYYMMDDHH24MI'),payload->'volume'),'{}')
         FROM market_bars WHERE product='TX' AND contract=month AND trading_date=day AND session=sess
         AND resolution='1' AND source_kind='official' AND (physical IS NULL OR
         start_time>=physical::timestamp AT TIME ZONE 'Asia/Taipei' AND start_time<(physical+1)::timestamp AT TIME ZONE 'Asia/Taipei'))
 FROM tx_tick_sessions a WHERE a.trading_date=day AND a.contract=month AND a.session=sess
$$;
ALTER FUNCTION market_session_volume_verified(text,text,date,text) RENAME TO market_daily_volume_verified;
CREATE FUNCTION market_session_volume_verified(sym text, month text, day date, sess text)
RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT CASE WHEN sym='TX' THEN coalesce(tx_tick_volume_matches(month,day,sess,NULL), market_daily_volume_verified(sym,month,day,sess)) ELSE false END
$$;
