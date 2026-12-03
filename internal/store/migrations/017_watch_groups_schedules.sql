CREATE TABLE watchlist_groups (
 id bigserial PRIMARY KEY,user_id bigint NOT NULL REFERENCES users(id),name text NOT NULL CHECK(length(name) BETWEEN 1 AND 50),position integer NOT NULL DEFAULT 0,is_default boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(user_id,name),UNIQUE(user_id,id)
);
CREATE UNIQUE INDEX watchlist_one_default ON watchlist_groups(user_id) WHERE is_default;
CREATE TABLE watchlist_group_members(
 user_id bigint NOT NULL,group_id bigint NOT NULL,symbol text NOT NULL REFERENCES instruments(symbol),created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(user_id,group_id,symbol),FOREIGN KEY(user_id,group_id) REFERENCES watchlist_groups(user_id,id) ON DELETE CASCADE
);
CREATE INDEX watchlist_members_symbol ON watchlist_group_members(user_id,symbol);
INSERT INTO watchlist_groups(user_id,name,is_default) SELECT id,'預設群組',true FROM users;
INSERT INTO watchlist_group_members(user_id,group_id,symbol,created_at) SELECT w.user_id,g.id,w.symbol,w.created_at FROM watchlists w JOIN watchlist_groups g ON g.user_id=w.user_id AND g.is_default;
CREATE FUNCTION sync_watchlist_union() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='INSERT' THEN INSERT INTO watchlists(user_id,symbol) VALUES(NEW.user_id,NEW.symbol) ON CONFLICT DO NOTHING;RETURN NEW;
 ELSE DELETE FROM watchlists WHERE user_id=OLD.user_id AND symbol=OLD.symbol AND NOT EXISTS(SELECT 1 FROM watchlist_group_members WHERE user_id=OLD.user_id AND symbol=OLD.symbol);RETURN OLD;END IF;
END $$;
CREATE TRIGGER watchlist_union AFTER INSERT OR DELETE ON watchlist_group_members FOR EACH ROW EXECUTE FUNCTION sync_watchlist_union();
CREATE FUNCTION default_watchlist_group() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO watchlist_groups(user_id,name,is_default) VALUES(NEW.id,'預設群組',true);RETURN NEW;END $$;
CREATE TRIGGER watchlist_new_user AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION default_watchlist_group();
CREATE TABLE dataset_schedule_runs (
 id bigserial PRIMARY KEY,dataset text NOT NULL,target_date date NOT NULL,due_at timestamptz NOT NULL,job_id bigint REFERENCES jobs(id),pipeline_id bigint REFERENCES jobs(id),state text NOT NULL DEFAULT 'scheduled',attempt integer NOT NULL DEFAULT 0,next_retry timestamptz,started_at timestamptz,finished_at timestamptz,checked_at timestamptz NOT NULL DEFAULT now(),UNIQUE(dataset,target_date)
);
CREATE INDEX dataset_schedule_due ON dataset_schedule_runs(due_at,state);

INSERT INTO settings(key,value) VALUES('dataset-release-epoch',to_jsonb((now() AT TIME ZONE 'Asia/Taipei')::date::text)) ON CONFLICT DO NOTHING;
