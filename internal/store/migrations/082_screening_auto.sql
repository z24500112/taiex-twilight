-- 自動選股通知 (user, 2026-12-23): a 選股範本 that runs by itself on the newest
-- day as soon as the evening's import has brought everything its conditions
-- read. The member is told when it starts and when it is done, the latter with
-- the stocks as an Excel file.
CREATE TABLE screening_auto (
    screener_id bigint PRIMARY KEY REFERENCES screeners(id) ON DELETE CASCADE,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    enabled boolean NOT NULL,
    -- Where both are sent: browser, telegram, discord.
    channels jsonb NOT NULL CHECK (jsonb_typeof(channels) = 'array' AND jsonb_array_length(channels) BETWEEN 1 AND 3),
    -- The newest day that is over with, so each day runs once: run, missing
    -- (something was still not in the morning after), error (it could not
    -- start) or before (it was all in when the member turned this on).
    last_date date,
    last_state text NOT NULL DEFAULT '' CHECK (last_state IN ('','run','missing','error','before')),
    last_note text NOT NULL DEFAULT '',
    last_run_id bigint REFERENCES screening_runs(id) ON DELETE SET NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX screening_auto_owner ON screening_auto(user_id);
CREATE INDEX screening_auto_enabled ON screening_auto(screener_id) WHERE enabled;

-- A run that started by itself, with where its member is told.
ALTER TABLE screening_runs ADD COLUMN auto_channels jsonb;

-- 任務通知 (user, 2026-12-23): of each kind of task, whether the member is told
-- when it starts and when it ends, and where. Without a row: when it ends,
-- wherever the member can be reached, and nothing of 處置股推論. notify_task_settings, one choice for all
-- of them, is copied and no longer read.
CREATE TABLE notify_task_choices (
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('screening','backtest','pine_notify','disposition')),
    on_start boolean NOT NULL,
    on_end boolean NOT NULL,
    channels jsonb NOT NULL CHECK (jsonb_typeof(channels) = 'array' AND jsonb_array_length(channels) BETWEEN 1 AND 3),
    min_seconds integer NOT NULL CHECK (min_seconds IN (0,30,60,300)),
    -- 處置股推論: the member's watchlist stocks alone.
    watch_only boolean NOT NULL DEFAULT false,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, kind)
);
INSERT INTO notify_task_choices(user_id,kind,on_start,on_end,channels,min_seconds)
 SELECT s.user_id,k,false,s.kinds ? k,s.channels,s.min_seconds FROM notify_task_settings s CROSS JOIN unnest(ARRAY['screening','backtest','pine_notify']) k;

-- What is under way when this comes in started long ago.
ALTER TABLE notify_tasks DROP CONSTRAINT notify_tasks_outcome_check;
ALTER TABLE notify_tasks ADD CONSTRAINT notify_tasks_outcome_check CHECK (outcome IN ('started','done','failed'));
INSERT INTO notify_tasks(kind,task_id,outcome)
 SELECT kind,id,'started' FROM jobs WHERE kind IN ('screening','backtest') AND state IN ('running','waiting','paused')
 UNION ALL SELECT 'pine_notify',id,'started' FROM pine_notify_runs WHERE state='running';

-- 處置股推論 (user, 2026-12-23): each evening's candidates, pushed once the
-- lists and the figures they are graded from are in, and again when a later
-- reading of the lists changes them. snapshot is what the member was told.
CREATE TABLE notify_disposition (
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date date NOT NULL,
    snapshot text NOT NULL,
    pushes integer NOT NULL DEFAULT 1,
    delivery_id bigint,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, date)
);
