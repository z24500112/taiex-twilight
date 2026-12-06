-- Pine script notifications: a member's v6 indicator runs on a stock scope
-- after each day's import, and the texts it draws on the latest daily bar are
-- mailed as a workbook.

-- What a member set up. The script is copied in, so a later edit to the
-- script library does not change a notification behind the member's back.
CREATE TABLE pine_notify_rules (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 128),
    script_id bigint REFERENCES pine_scripts(id) ON DELETE SET NULL,
    source text NOT NULL CHECK (length(source) BETWEEN 1 AND 1048576),
    bars integer NOT NULL DEFAULT 500 CHECK (bars BETWEEN 100 AND 5000),
    -- The stock scope, chosen as a screening's: markets, symbols, ETF, watch groups, capital tiers.
    universe jsonb NOT NULL,
    -- The phrases to be told about: a stock is listed when a line of a text on its last bar contains one.
    markers jsonb NOT NULL DEFAULT '[]',
    -- List every stock with any text on its last bar, whatever it says.
    notify_all boolean NOT NULL DEFAULT false,
    -- prices: once the day's prices are imported; postclose: once the whole after-hours day is.
    trigger_mode text NOT NULL DEFAULT 'prices' CHECK (trigger_mode IN ('prices','postclose')),
    send_empty boolean NOT NULL DEFAULT true,
    enabled boolean NOT NULL DEFAULT false,
    -- When it was switched on: only a day that completes after this is run.
    armed_at timestamptz,
    -- The texts the script can draw (pinescreen.Analysis), read by the worker.
    analysis jsonb,
    analysis_state text NOT NULL DEFAULT 'pending' CHECK (analysis_state IN ('pending','done','failed')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pine_notify_rules_by_user ON pine_notify_rules(user_id, id);
CREATE INDEX pine_notify_rules_to_analyze ON pine_notify_rules(id) WHERE analysis_state = 'pending';

-- One calculation of a notification for one trading day, with what it ran:
-- a run keeps its own copy of the script and the choices.
CREATE TABLE pine_notify_runs (
    id bigserial PRIMARY KEY,
    rule_id bigint NOT NULL REFERENCES pine_notify_rules(id) ON DELETE CASCADE,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    trading_date date NOT NULL,
    origin text NOT NULL CHECK (origin IN ('schedule','manual')),
    state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed','cancelled')),
    name text NOT NULL,
    source text NOT NULL,
    bars integer NOT NULL,
    universe jsonb NOT NULL,
    markers jsonb NOT NULL,
    notify_all boolean NOT NULL,
    send_mail boolean NOT NULL,
    send_empty boolean NOT NULL,
    -- A trial calculates only the first stocks of the scope; 0 is all of it.
    sample integer NOT NULL DEFAULT 0 CHECK (sample >= 0),
    -- The scope's stocks as resolved when the run started, so a resumed run goes on with the same list.
    symbols jsonb,
    total integer NOT NULL DEFAULT 0,
    done integer NOT NULL DEFAULT 0,
    hits integer NOT NULL DEFAULT 0,
    errors integer NOT NULL DEFAULT 0,
    -- sha256 of the Pine engine that calculated it.
    runtime text NOT NULL DEFAULT '',
    error text NOT NULL DEFAULT '',
    lease_until timestamptz,
    mail_state text NOT NULL DEFAULT 'pending' CHECK (mail_state IN ('pending','skipped','sent','failed')),
    mail_attempts integer NOT NULL DEFAULT 0,
    mail_next timestamptz,
    mail_error text NOT NULL DEFAULT '',
    mailed_to text NOT NULL DEFAULT '',
    mailed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    completed_at timestamptz
);
-- A notification is calculated and mailed once for a trading day.
CREATE UNIQUE INDEX pine_notify_runs_daily ON pine_notify_runs(rule_id, trading_date) WHERE origin = 'schedule';
CREATE INDEX pine_notify_runs_by_rule ON pine_notify_runs(rule_id, id DESC);
CREATE INDEX pine_notify_runs_open ON pine_notify_runs(id) WHERE state IN ('queued','running');
-- A run that failed is mailed too, so a broken script is not taken for a quiet day.
CREATE INDEX pine_notify_runs_mail ON pine_notify_runs(mail_next) WHERE state IN ('completed','failed') AND mail_state = 'pending';

-- Each stock of a run: every text on its last bar, not only the ticked
-- phrases, so the page can show what the script really drew.
CREATE TABLE pine_notify_results (
    run_id bigint NOT NULL REFERENCES pine_notify_runs(id) ON DELETE CASCADE,
    symbol text NOT NULL,
    name text NOT NULL DEFAULT '',
    market text NOT NULL DEFAULT '',
    -- ok: calculated; stale: no bar on the trading date; error: the script or the data failed.
    status text NOT NULL CHECK (status IN ('ok','stale','error')),
    labels jsonb NOT NULL DEFAULT '[]',
    matched text[] NOT NULL DEFAULT '{}',
    -- Such as the minute timeframes the script asked for and the site has no candles of.
    notes jsonb NOT NULL DEFAULT '{}',
    error text NOT NULL DEFAULT '',
    PRIMARY KEY (run_id, symbol)
);
