-- Separate contract/session keys: these are never stock prices or SOP inputs.
CREATE TABLE market_products (
 id text PRIMARY KEY, name text NOT NULL, kind text NOT NULL CHECK(kind IN('index','future')),
 source_id text NOT NULL, snapshot_id text NOT NULL, price_unit text NOT NULL DEFAULT '點',
 quantity_unit text, timezone text NOT NULL DEFAULT 'Asia/Taipei'
);
INSERT INTO market_products(id,name,kind,source_id,snapshot_id,quantity_unit) VALUES
 ('TAIEX','台灣加權指數','index','TAIEX','001',NULL),('TPEX','櫃買指數','index','TPEx','101',NULL),
 ('TX','臺指期','future','TX','TXF','口');
INSERT INTO instruments(symbol,name,market,kind) VALUES
 ('IDX:TAIEX','台灣加權指數','index','index'),('IDX:TPEX','櫃買指數','index','index'),('FUT:TX:NEAR','臺指期近月連續','taifex','future') ON CONFLICT DO NOTHING;
CREATE TABLE market_contracts (
 product text NOT NULL REFERENCES market_products(id), month text NOT NULL,
 snapshot_id text, expires_on date, expiry_source text NOT NULL DEFAULT '', listed_on date,
 updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(product,month)
);
CREATE TABLE market_bars (
 product text NOT NULL REFERENCES market_products(id), contract text NOT NULL DEFAULT '',
 resolution text NOT NULL CHECK(resolution IN('day','1')), session text NOT NULL CHECK(session IN('day','night')),
 trading_date date NOT NULL, start_time timestamptz NOT NULL, source_kind text NOT NULL CHECK(source_kind IN('official','sampled')),
 payload jsonb NOT NULL, revision bigint NOT NULL DEFAULT 1, updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(product,contract,resolution,start_time,source_kind)
);
CREATE INDEX market_bars_read ON market_bars(product,resolution,trading_date,contract,start_time);
CREATE TABLE market_raw (
 dataset text NOT NULL, query_date date NOT NULL, payload jsonb NOT NULL, fetched_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(dataset,query_date)
);
CREATE TABLE market_quotes (product text NOT NULL,contract text NOT NULL DEFAULT '',payload jsonb NOT NULL,updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(product,contract));
CREATE TABLE market_completeness (
 product text NOT NULL, dataset text NOT NULL, query_date date NOT NULL, state text NOT NULL,
 rows integer NOT NULL DEFAULT 0, message text NOT NULL DEFAULT '', checked_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(product,dataset,query_date)
);
CREATE TABLE market_schedule_runs (dataset text NOT NULL, date date NOT NULL, due_at timestamptz NOT NULL,job_id bigint REFERENCES jobs(id),PRIMARY KEY(dataset,date));
CREATE TABLE market_collector_status (id text PRIMARY KEY,updated_at timestamptz NOT NULL DEFAULT now(),message text NOT NULL DEFAULT '');
CREATE SEQUENCE market_revision_seq;
ALTER TABLE market_bars ALTER COLUMN revision SET DEFAULT nextval('market_revision_seq');
CREATE TABLE market_calendar (date date PRIMARY KEY,is_open boolean NOT NULL,night_open boolean NOT NULL DEFAULT true,source text NOT NULL,updated_at timestamptz NOT NULL DEFAULT now());
