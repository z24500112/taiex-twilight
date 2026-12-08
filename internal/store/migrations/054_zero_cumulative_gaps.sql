-- A stock whose regular-session cumulative volume is still zero after a gap
-- traded nothing in it, whatever its daily total holds: odd lots and the
-- after-hours fixed-price match count there, so a day can have volume while
-- the official minute file is empty. Neither the tape nor the minute prefix
-- can then be compared, and the gap stayed open, retried for ever (job 170037:
-- 28 such stocks on 2026-12-07, each missing only the opening minute). The
-- snapshots' total is NULL when the source omits it, so zero is an
-- observation.
-- The body reads tables of earlier migrations; check it when it runs.
SET LOCAL check_function_bodies = off;
CREATE OR REPLACE FUNCTION stock_gap_volume_verified(sym text, day date, sess text, gap_end timestamptz)
RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT coalesce((SELECT t.volumes=coalesce((SELECT jsonb_object_agg(to_char(o.minute AT TIME ZONE 'Asia/Taipei','YYYYMMDDHH24MI'),o.volume)
        FROM official_minutes o WHERE o.symbol=sym AND o.date=day AND o.session=sess),'{}'::jsonb)
    FROM finmind_minute_ticks t WHERE t.symbol=sym AND t.contract='' AND t.physical_date=day AND t.trading_date=day AND t.session=sess),
    stock_sample_volume_verified(sym,day,sess,gap_end))
 OR EXISTS(SELECT 1 FROM sampled_minutes s WHERE s.symbol=sym AND s.date=day AND s.session=sess
    AND s.minute>=gap_end AND s.last_total=0)
$$;
