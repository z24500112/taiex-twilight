CREATE TABLE strategies (
 id bigserial PRIMARY KEY, user_id bigint NOT NULL REFERENCES users(id),
 name text NOT NULL, draft jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE strategy_versions (
 id bigserial PRIMARY KEY, strategy_id bigint NOT NULL REFERENCES strategies(id),
 version integer NOT NULL, definition jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(strategy_id,version)
);
CREATE TABLE research_publications (
 dataset text NOT NULL, symbol text NOT NULL, period date NOT NULL, record_key text NOT NULL,
 published_at timestamptz NOT NULL, available_at timestamptz NOT NULL, source_url text NOT NULL,
 evidence jsonb NOT NULL, revision bigint NOT NULL, PRIMARY KEY(dataset,symbol,period,record_key,revision)
);
CREATE TABLE backtests (
 id bigserial PRIMARY KEY, user_id bigint NOT NULL REFERENCES users(id), version_id bigint NOT NULL REFERENCES strategy_versions(id),
 job_id bigint UNIQUE REFERENCES jobs(id), start_date date NOT NULL, end_date date NOT NULL,
 preflight jsonb NOT NULL DEFAULT '{}', snapshot jsonb, checkpoint jsonb NOT NULL DEFAULT '{}',
 result jsonb, engine_version text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz
);
CREATE TABLE backtest_inputs (
 run_id bigint NOT NULL REFERENCES backtests(id), symbol text NOT NULL, payload jsonb NOT NULL,
 PRIMARY KEY(run_id,symbol)
);
CREATE TABLE backtest_steps (
 run_id bigint NOT NULL REFERENCES backtests(id), step_key text NOT NULL, equity jsonb NOT NULL,
 trades jsonb NOT NULL DEFAULT '[]', diagnostics jsonb NOT NULL DEFAULT '[]', PRIMARY KEY(run_id,step_key)
);
CREATE TABLE user_workbench_preferences (
 user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, value jsonb NOT NULL DEFAULT '{}', updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION immutable_strategy_version() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'published strategy versions are immutable'; END$$;
CREATE TRIGGER strategy_version_immutable BEFORE UPDATE OR DELETE ON strategy_versions FOR EACH ROW EXECUTE FUNCTION immutable_strategy_version();
CREATE INDEX strategies_owner ON strategies(user_id,id);
CREATE INDEX backtests_owner ON backtests(user_id,id);

CREATE TABLE backtest_bars (
 run_id bigint NOT NULL REFERENCES backtests(id), symbol text NOT NULL, kind text NOT NULL,
 date date NOT NULL, key text NOT NULL, payload jsonb NOT NULL,
 PRIMARY KEY(run_id,symbol,kind,key)
);
CREATE INDEX backtest_bars_day ON backtest_bars(run_id,date,kind);

-- A fund's current name or ticker suffix is not historical tax classification evidence.
CREATE TABLE research_tax_classifications (
 symbol text NOT NULL REFERENCES instruments(symbol), from_date date NOT NULL, to_date date NOT NULL,
 classification text NOT NULL CHECK (classification IN ('equity_etf','bond_etf')),
 source_url text NOT NULL, evidence jsonb NOT NULL, revision bigint NOT NULL,
 PRIMARY KEY(symbol,from_date), CHECK(to_date>=from_date)
);
