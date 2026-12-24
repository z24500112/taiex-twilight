-- 個股提醒 (user, 2026-12-24; 策略優化模組): a stock a member entered, by
-- their own record or still held at the end of a backtest, and when to be
-- told to look at it. It changes no backtest and places no order.
CREATE TABLE position_reminders (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    symbol text NOT NULL,
    entry_date date NOT NULL,
    entry_price double precision NOT NULL CHECK (entry_price > 0),
    -- The backtest the position is from, as it was at that backtest's end.
    run_id bigint REFERENCES backtests(id) ON DELETE SET NULL,
    position jsonb,
    as_of date,
    note text NOT NULL DEFAULT '',
    rule jsonb NOT NULL,
    version integer NOT NULL DEFAULT 1,
    enabled boolean NOT NULL DEFAULT true,
    -- The last day judged, and the position on it.
    checked_through date,
    last jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((position IS NULL) = (as_of IS NULL))
);
CREATE INDEX position_reminders_user ON position_reminders(user_id);
CREATE TABLE position_reminder_hits (
    id bigserial PRIMARY KEY,
    reminder_id bigint NOT NULL REFERENCES position_reminders(id) ON DELETE CASCADE,
    version integer NOT NULL,
    date date NOT NULL,
    rule jsonb NOT NULL,
    -- The position that day and how the condition was judged.
    day jsonb NOT NULL,
    seen_at timestamptz,
    told boolean NOT NULL DEFAULT false,
    delivery_id bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    -- Told once for a version of its rule.
    UNIQUE (reminder_id, version)
);
CREATE INDEX position_reminder_hits_untold ON position_reminder_hits(id) WHERE NOT told;
ALTER TABLE notify_task_choices DROP CONSTRAINT notify_task_choices_kind_check;
ALTER TABLE notify_task_choices ADD CONSTRAINT notify_task_choices_kind_check CHECK (kind IN ('screening','backtest','pine_notify','disposition','reminder'));
