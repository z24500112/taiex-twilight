-- 規則組合 (user, 2026-12-24; 策略優化模組): a member's rules of five kinds,
-- the combinations of them a strategy has, and the backtests that compare
-- the combinations. A rule's edit makes a new version; what used the old one
-- keeps it.
CREATE TABLE strategy_rules (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('entry','exit','stop','hold','add')),
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz
);
CREATE INDEX strategy_rules_user ON strategy_rules(user_id) WHERE deleted_at IS NULL;
CREATE TABLE strategy_rule_versions (
    id bigserial PRIMARY KEY,
    rule_id bigint NOT NULL REFERENCES strategy_rules(id) ON DELETE CASCADE,
    version integer NOT NULL,
    rule jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (rule_id, version)
);
CREATE TABLE strategy_combos (
    id bigserial PRIMARY KEY,
    strategy_id bigint NOT NULL REFERENCES strategies(id) ON DELETE CASCADE,
    name text NOT NULL,
    enabled boolean NOT NULL DEFAULT true,
    entry_version bigint NOT NULL REFERENCES strategy_rule_versions(id),
    exit_version bigint NOT NULL REFERENCES strategy_rule_versions(id),
    stop_version bigint REFERENCES strategy_rule_versions(id),
    hold_version bigint REFERENCES strategy_rule_versions(id),
    add_version bigint REFERENCES strategy_rule_versions(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX strategy_combos_strategy ON strategy_combos(strategy_id);
-- A comparison: its combinations are backtested one after another, so that
-- other members' backtests come between.
CREATE TABLE backtest_batches (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    strategy_id bigint NOT NULL REFERENCES strategies(id) ON DELETE CASCADE,
    start_date date NOT NULL,
    end_date date NOT NULL,
    fill_missing boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    cancelled_at timestamptz,
    completed_at timestamptz
);
CREATE INDEX backtest_batches_strategy ON backtest_batches(strategy_id, id DESC);
CREATE INDEX backtest_batches_open ON backtest_batches(id) WHERE completed_at IS NULL;
CREATE TABLE backtest_batch_items (
    batch_id bigint NOT NULL REFERENCES backtest_batches(id) ON DELETE CASCADE,
    place integer NOT NULL,
    name text NOT NULL,
    version_id bigint NOT NULL REFERENCES strategy_versions(id) ON DELETE CASCADE,
    run_id bigint UNIQUE REFERENCES backtests(id) ON DELETE SET NULL,
    PRIMARY KEY (batch_id, place)
);
-- A comparison is told about once, as a whole.
ALTER TABLE notify_tasks DROP CONSTRAINT notify_tasks_kind_check;
ALTER TABLE notify_tasks ADD CONSTRAINT notify_tasks_kind_check CHECK (kind IN ('screening','backtest','backtest_batch','pine_notify'));
