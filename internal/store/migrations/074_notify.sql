-- 通知設定: a member's rules scanned during the session on the live quotes
-- (a 快速選股 condition and scope judged on today's provisional daily bar),
-- and Web Push notifications to the member's browsers (user, 2026-12-19).

CREATE TABLE notify_rules (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
    enabled boolean NOT NULL DEFAULT false,
    -- The condition and the stock scope, as a 快速選股 ScreenDefinition.
    definition jsonb NOT NULL,
    -- Minutes between scans, counted from start.
    interval_minutes integer NOT NULL DEFAULT 5 CHECK (interval_minutes IN (1,3,5,10,15)),
    -- The scan window, Taipei time, within 09:00–13:30.
    start_time text NOT NULL DEFAULT '09:00' CHECK (start_time ~ '^[0-9]{2}:[0-9]{2}$'),
    end_time text NOT NULL DEFAULT '13:30' CHECK (end_time ~ '^[0-9]{2}:[0-9]{2}$'),
    title_template text NOT NULL CHECK (length(title_template) BETWEEN 1 AND 80),
    body_template text NOT NULL CHECK (length(body_template) BETWEEN 1 AND 300),
    -- The last scan: when, from which quote time, how long, what it found or why it was skipped.
    last_scan_at timestamptz,
    last_data_at timestamptz,
    last_scan_ms integer,
    last_scan_total integer,
    last_scan_matched integer,
    last_scan_note text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notify_rules_by_user ON notify_rules(user_id, id);
CREATE INDEX notify_rules_enabled ON notify_rules(id) WHERE enabled;

-- A browser that accepted push for a member: its push endpoint and keys.
-- A disabled one stays listed so the member sees why it went quiet.
CREATE TABLE notify_subscriptions (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint text NOT NULL UNIQUE CHECK (length(endpoint) BETWEEN 1 AND 2048),
    p256dh text NOT NULL,
    auth text NOT NULL,
    label text NOT NULL DEFAULT '' CHECK (length(label) <= 120),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    last_success_at timestamptz,
    failures integer NOT NULL DEFAULT 0,
    last_error text NOT NULL DEFAULT '',
    disabled_at timestamptz
);
CREATE INDEX notify_subscriptions_by_user ON notify_subscriptions(user_id, id);

-- A stock a rule told about on a day: once a day for each rule and stock.
CREATE TABLE notify_hits (
    rule_id bigint NOT NULL REFERENCES notify_rules(id) ON DELETE CASCADE,
    date date NOT NULL,
    symbol text NOT NULL,
    name text NOT NULL DEFAULT '',
    first_at timestamptz NOT NULL DEFAULT now(),
    -- The quote time it matched on, and the condition's values then.
    data_at timestamptz,
    values jsonb NOT NULL DEFAULT '{}',
    delivery_id bigint,
    PRIMARY KEY (rule_id, date, symbol)
);
CREATE INDEX notify_hits_by_date ON notify_hits(date);

-- One push: the stocks that newly matched in a scan, merged, and how each
-- of the member's browsers took it. A test push has no rule.
CREATE TABLE notify_deliveries (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    rule_id bigint REFERENCES notify_rules(id) ON DELETE SET NULL,
    rule_name text NOT NULL DEFAULT '',
    date date NOT NULL,
    data_at timestamptz,
    symbols jsonb NOT NULL DEFAULT '[]',
    title text NOT NULL,
    body text NOT NULL,
    -- Each browser's answer: subscription id, label, status, error.
    results jsonb NOT NULL DEFAULT '[]',
    sent integer NOT NULL DEFAULT 0,
    failed integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notify_deliveries_by_user ON notify_deliveries(user_id, id DESC);
CREATE INDEX notify_deliveries_by_date ON notify_deliveries(date);
