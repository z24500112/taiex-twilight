-- The stock page's 公司基本資料 and 估值 (user, 2026-12-22).

-- A company as the exchanges' daily open data lists it (上市、上櫃、興櫃公司
-- 基本資料, the file the paid capital is read from) and, from its page on
-- the Market Observation Post System, what it does (主要經營業務). details
-- holds the fields that are only shown.
CREATE TABLE company_profiles (
    symbol text PRIMARY KEY,
    market text NOT NULL CHECK (market IN ('twse','tpex','emerging')),
    data_date date NOT NULL,
    name text NOT NULL,
    founded_on date,
    listed_on date,
    par_value text NOT NULL DEFAULT '',
    issued_shares bigint CHECK (issued_shares > 0),
    details jsonb NOT NULL DEFAULT '{}',
    business text NOT NULL DEFAULT '',
    business_at timestamptz,
    business_next timestamptz NOT NULL DEFAULT now(),
    business_error text NOT NULL DEFAULT ''
);

-- One FactSet survey as 鉅亨網's 台股預估 reports it: the analysts' earnings
-- per share and revenue for three years, or their target price. Only the
-- numbers, the date and the article's id are kept; the text stays at its
-- source. Each survey is its own row.
CREATE TABLE consensus_estimates (
    news_id bigint PRIMARY KEY,
    symbol text NOT NULL,
    published_at timestamptz NOT NULL,
    kind text NOT NULL CHECK (kind IN ('eps','target')),
    analysts integer NOT NULL CHECK (analysts > 0),
    target numeric CHECK (target > 0),
    detail jsonb NOT NULL,
    fetched_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX consensus_estimates_symbol ON consensus_estimates(symbol, published_at DESC);

-- The surveys by calendar month: which are complete, and the articles whose
-- numbers could not be read (id and reason), so that none is guessed.
CREATE TABLE consensus_months (
    month date PRIMARY KEY,
    articles integer NOT NULL DEFAULT 0,
    unread jsonb NOT NULL DEFAULT '[]',
    complete boolean NOT NULL DEFAULT false,
    next_attempt timestamptz NOT NULL DEFAULT now(),
    error text NOT NULL DEFAULT ''
);
