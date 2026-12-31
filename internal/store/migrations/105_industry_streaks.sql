-- 產業連續流入通知 (user, 2027-01-01): off until a member asks for it. What
-- is looked at (a measure of 資金流向) and how many days in a row make one.
ALTER TABLE notify_task_choices ADD COLUMN flow_measure text NOT NULL DEFAULT 'inst' CHECK (flow_measure IN ('inst','broker','foreign','trust','share'));
ALTER TABLE notify_task_choices ADD COLUMN flow_days integer NOT NULL DEFAULT 3 CHECK (flow_days BETWEEN 2 AND 20);
ALTER TABLE notify_task_choices DROP CONSTRAINT notify_task_choices_kind_check;
ALTER TABLE notify_task_choices ADD CONSTRAINT notify_task_choices_kind_check CHECK (kind IN ('screening','backtest','pine_notify','disposition','reminder','closure','industry_flow'));

-- A member is told of a day once.
CREATE TABLE industry_flow_notices (
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date date NOT NULL,
    delivery_id bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, date)
);
