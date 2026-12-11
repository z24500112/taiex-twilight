-- The exchanges' attention announcements (公布注意交易資訊), dispositions
-- (處置有價證券) and lists of securities one attention away from disposition
-- (公布注意累計次數可能達處置標準之有價證券), from the TWSE and TPEx websites.
-- clauses are the 款 of 第四條 the announcement names; counted is whether
-- one of 第一款 to 第八款 is among them (only those count toward disposition).
CREATE TABLE exchange_attention (
 market text NOT NULL,
 date date NOT NULL,
 symbol text NOT NULL,
 name text NOT NULL,
 clauses smallint[] NOT NULL,
 counted boolean NOT NULL,
 description text NOT NULL,
 close double precision,
 pe double precision,
 PRIMARY KEY (symbol, date, market)
);
CREATE INDEX exchange_attention_date ON exchange_attention (date);

-- A disposition starts on the business day after its announcement. repeat is
-- a second or later disposition within 30 business days; day_trade a period
-- stretched for 第十三款; match_minutes the stated matching interval (0 when
-- not stated); prepay 'partial' (orders of 10 lots, or 30 a day), 'all' or ''.
CREATE TABLE exchange_dispositions (
 market text NOT NULL,
 announced_on date NOT NULL,
 symbol text NOT NULL,
 name text NOT NULL,
 condition text NOT NULL,
 measure text NOT NULL,
 period_start date NOT NULL,
 period_end date NOT NULL,
 repeat boolean NOT NULL,
 day_trade boolean NOT NULL,
 match_minutes integer NOT NULL,
 prepay text NOT NULL,
 content text NOT NULL,
 PRIMARY KEY (symbol, announced_on, period_start, market)
);
CREATE INDEX exchange_dispositions_period ON exchange_dispositions (period_end, period_start);

-- Only the latest business day's list is published: each day is kept as read.
CREATE TABLE exchange_disposition_candidates (
 market text NOT NULL,
 date date NOT NULL,
 symbol text NOT NULL,
 name text NOT NULL,
 situation text NOT NULL,
 PRIMARY KEY (date, market, symbol)
);

-- The ranges read: a day (start_date=end_date) or a month of the history.
-- kind is 'attention', 'disposition' or 'candidates'. A day is read again
-- every half hour until final (the next morning).
CREATE TABLE exchange_notice_imports (
 market text NOT NULL,
 kind text NOT NULL,
 start_date date NOT NULL,
 end_date date NOT NULL,
 next_attempt timestamptz NOT NULL DEFAULT now(),
 imported_at timestamptz,
 final boolean NOT NULL DEFAULT false,
 row_count integer,
 error text,
 PRIMARY KEY (market, kind, start_date, end_date)
);

-- Each business day's stocks one counted attention away from disposition,
-- with what the next day would need to trigger it and the chips around it,
-- computed from the figures known that evening (internal/disposition).
CREATE TABLE disposition_watch (
 date date NOT NULL,
 symbol text NOT NULL,
 market text NOT NULL,
 name text NOT NULL,
 routes text[] NOT NULL,
 needs_first boolean NOT NULL,
 official boolean NOT NULL,
 situation text NOT NULL,
 level text NOT NULL,
 distance double precision,
 thresholds jsonb NOT NULL,
 evidence jsonb NOT NULL,
 PRIMARY KEY (date, symbol)
);

-- The days computed, with what their figures were read from.
CREATE TABLE disposition_watch_days (
 date date PRIMARY KEY,
 signature text NOT NULL,
 row_count integer NOT NULL,
 computed_at timestamptz NOT NULL DEFAULT now()
);

-- A member's choice about the evening mail of their watchlist's stocks
-- (default on), and the mails sent, one a member a day.
CREATE TABLE user_disposition_mail (
 user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 enabled boolean NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE disposition_mail_log (
 user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 date date NOT NULL,
 symbols text[] NOT NULL,
 recipient text NOT NULL DEFAULT '',
 dry_run boolean NOT NULL DEFAULT false,
 sent_at timestamptz,
 error text,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (user_id, date)
);
