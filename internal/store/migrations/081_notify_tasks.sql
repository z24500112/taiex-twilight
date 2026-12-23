-- 任務完成通知 (user, 2026-12-23): a member is told when their own 快速選股,
-- 策略回測 or Pine 腳本通知 has finished, over the same browsers, Telegram
-- chats and Discord webhooks as 通知規則.

-- A member's choices; without a row, the defaults: every kind of task, to the
-- browsers, unless it took less than half a minute.
CREATE TABLE notify_task_settings (
    user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    kinds jsonb NOT NULL CHECK (jsonb_typeof(kinds) = 'array'),
    channels jsonb NOT NULL CHECK (jsonb_typeof(channels) = 'array' AND jsonb_array_length(channels) BETWEEN 1 AND 3),
    min_seconds integer NOT NULL CHECK (min_seconds IN (0,30,60,300)),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- The finished tasks already seen, so each is told about once: done, or
-- failed (and then done, when the member ran it again). Without a delivery
-- the member did not want it.
CREATE TABLE notify_tasks (
    kind text NOT NULL CHECK (kind IN ('screening','backtest','pine_notify')),
    -- The job, or the run of a Pine 腳本通知.
    task_id bigint NOT NULL,
    outcome text NOT NULL CHECK (outcome IN ('done','failed')),
    delivery_id bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (kind, task_id, outcome)
);
INSERT INTO notify_tasks(kind, task_id, outcome)
 SELECT kind, id, CASE WHEN state = 'needs_input' THEN 'failed' ELSE 'done' END FROM jobs
  WHERE kind IN ('screening','backtest') AND state IN ('completed','completed_with_errors','needs_input')
 UNION ALL SELECT 'pine_notify', id, CASE WHEN state = 'failed' THEN 'failed' ELSE 'done' END FROM pine_notify_runs WHERE state IN ('completed','failed');
CREATE INDEX jobs_member_tasks ON jobs(updated_at) WHERE kind IN ('screening','backtest');
CREATE INDEX pine_notify_runs_finished ON pine_notify_runs(completed_at) WHERE state IN ('completed','failed');

-- What a delivery is about: a rule's stocks, a test, or a task with where its
-- result is: {"kind":"screening","run":12}, a Pine 腳本通知 with its rule too.
ALTER TABLE notify_deliveries ADD COLUMN task jsonb;
