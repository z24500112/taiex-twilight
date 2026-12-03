-- Return the last continuous-session boundary covered by independent volume
-- evidence for this revision of the official minute file. A NULL boundary
-- leaves the existing missing-minute behavior in effect.
CREATE FUNCTION stock_continuous_verified_until(sym text, day date)
RETURNS timestamptz LANGUAGE plpgsql STABLE STRICT AS $$
DECLARE
    opening timestamptz := (day + time '09:00') AT TIME ZONE 'Asia/Taipei';
    closing timestamptz := (day + time '13:25') AT TIME ZONE 'Asia/Taipei';
    has_tape boolean;
    low_minute integer := 0;
    high_minute integer := (extract(epoch FROM (closing-opening)) / 60)::integer - 1;
    probe integer;
BEGIN
    SELECT EXISTS (SELECT 1 FROM finmind_minute_ticks
        WHERE symbol=sym AND contract='' AND physical_date=day AND trading_date=day AND session='regular')
        INTO has_tape;
    IF NOT has_tape AND NOT EXISTS (SELECT 1 FROM sampled_minutes
        WHERE symbol=sym AND date=day AND session='regular' AND last_total>0) THEN
        RETURN NULL;
    END IF;
    -- Recovery also supports emerging stocks, whose daily aggregate can
    -- certify that venue's session. Never use that basis for a listed chart.
    IF NOT has_tape AND EXISTS (SELECT 1 FROM prices WHERE symbol=sym AND date=day AND market='emerging') THEN
        RETURN NULL;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM official_minute_days d
        JOIN official_minutes m ON m.symbol=d.symbol AND m.date=d.date
        WHERE d.symbol=sym AND d.date=day
        GROUP BY d.row_count,d.revision HAVING count(*)=d.row_count
        AND bool_and(m.revision=d.revision AND m.volume IS NOT NULL AND m.volume>=0)) THEN
        RETURN NULL;
    END IF;
    IF stock_gap_volume_verified(sym,day,'regular',closing) THEN
        RETURN closing;
    END IF;
    -- An exact tick file covers the whole session. A disagreement takes
    -- precedence over every sampled total, just as it does in gap recovery.
    IF has_tape THEN RETURN NULL; END IF;

    -- The recovery predicate compares a nonnegative prefix sum with an
    -- independently observed cumulative total. Each later verified boundary
    -- therefore also covers the earlier gaps. Locate the partial-day endpoint.
    WHILE low_minute < high_minute LOOP
        probe := (low_minute + high_minute + 1) / 2;
        IF stock_gap_volume_verified(sym,day,'regular',opening + probe * interval '1 minute') THEN
            low_minute := probe;
        ELSE
            high_minute := probe - 1;
        END IF;
    END LOOP;
    IF low_minute > 0 THEN RETURN opening + low_minute * interval '1 minute'; END IF;
    RETURN NULL;
END;
$$;
