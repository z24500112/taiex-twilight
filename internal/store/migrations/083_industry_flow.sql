-- 資金流向 (user, 2026-12-24): what each industry of the listed and OTC
-- stocks traded on a day, how it moved, and what the institutions and the top
-- fifteen brokers bought of it, so that months of days can be played.
CREATE TABLE industry_flow_days (
    date date NOT NULL,
    industry text NOT NULL,
    stocks integer NOT NULL,
    up integer NOT NULL,
    down integer NOT NULL,
    -- NT dollars. cap is the market value at the close before, cap_change how
    -- much the day added to it: their ratio is the industry's move.
    amount double precision NOT NULL,
    cap double precision NOT NULL,
    cap_change double precision NOT NULL,
    -- Net buying in shares times each stock's average price of the day; NULL
    -- while the day's figures are not in.
    foreign_net double precision,
    trust_net double precision,
    dealer_net double precision,
    broker_net double precision,
    PRIMARY KEY (date, industry)
);
-- The days computed, each with what it was computed from.
CREATE TABLE industry_flow_marks (
    date date PRIMARY KEY,
    signature text NOT NULL,
    computed_at timestamptz NOT NULL DEFAULT now(),
    checked_at timestamptz NOT NULL DEFAULT now()
);
