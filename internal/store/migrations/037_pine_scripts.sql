CREATE TABLE pine_scripts (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 128),
    source text NOT NULL CHECK (length(source) > 0),
    import_path text NOT NULL DEFAULT '',
    revision bigint NOT NULL DEFAULT 1,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX pine_scripts_by_user ON pine_scripts(user_id, updated_at DESC, id DESC);
CREATE UNIQUE INDEX pine_scripts_by_import ON pine_scripts(user_id, import_path) WHERE import_path <> '';
