-- AI 連線 (user, 2026-12-28): a member's AI assistants (Claude, ChatGPT, Grok,
-- an application running a model on their own computer) work the site through
-- /mcp. Each is let in by its member, for what the member ticked. No secret is
-- kept as it is: codes, tokens and keys only by their hash.

-- A piece of software that asks to be let in: one that registered itself, or
-- one whose id is the address of its own public description.
CREATE TABLE ai_clients (
    id text PRIMARY KEY,
    name text NOT NULL,
    redirect_uris text[] NOT NULL,
    document boolean NOT NULL DEFAULT false,
    fetched_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ai_connections (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id text REFERENCES ai_clients(id) ON DELETE SET NULL,
    kind text NOT NULL CHECK (kind IN ('login','key')),
    software text NOT NULL,
    name text NOT NULL,
    scopes text[] NOT NULL,
    -- 精簡模式: fewer tools and shorter answers, for small models.
    compact boolean NOT NULL DEFAULT false,
    -- As a session: a changed password, role or 兩步驟驗證 ends it.
    auth_version bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz,
    -- A key's last day. A login lives as long as it is renewed.
    expires_at timestamptz,
    revoked_at timestamptz,
    revoked_by bigint REFERENCES users(id) ON DELETE SET NULL,
    revoke_reason text NOT NULL DEFAULT ''
);
CREATE INDEX ai_connections_user_idx ON ai_connections(user_id, id DESC);

CREATE TABLE ai_tokens (
    hash text PRIMARY KEY,
    connection_id bigint NOT NULL REFERENCES ai_connections(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('access','refresh','key')),
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    -- When a newer one took a refresh token's place.
    replaced_at timestamptz
);
CREATE INDEX ai_tokens_connection_idx ON ai_tokens(connection_id);
CREATE INDEX ai_tokens_expires_idx ON ai_tokens(expires_at);

-- What a member agreed to, until the software fetches its tokens with it.
CREATE TABLE ai_codes (
    hash text PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id text NOT NULL REFERENCES ai_clients(id) ON DELETE CASCADE,
    redirect_uri text NOT NULL,
    challenge text NOT NULL,
    software text NOT NULL,
    name text NOT NULL,
    scopes text[] NOT NULL,
    compact boolean NOT NULL,
    auth_version bigint NOT NULL,
    replaces bigint[] NOT NULL DEFAULT '{}',
    expires_at timestamptz NOT NULL,
    used_at timestamptz,
    connection_id bigint REFERENCES ai_connections(id) ON DELETE CASCADE
);

-- 操作紀錄, for thirty days: what was called, never what was said to the AI.
CREATE TABLE ai_calls (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    connection_id bigint NOT NULL REFERENCES ai_connections(id) ON DELETE CASCADE,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    at timestamptz NOT NULL DEFAULT now(),
    tool text NOT NULL,
    scope text NOT NULL,
    detail text NOT NULL DEFAULT '',
    ok boolean NOT NULL,
    error text NOT NULL DEFAULT '',
    took_ms integer NOT NULL
);
CREATE INDEX ai_calls_user_idx ON ai_calls(user_id, id DESC);
CREATE INDEX ai_calls_at_idx ON ai_calls(at);

-- Sites outside the built-in list that asked to be let in: refused until an
-- administrator allows them.
CREATE TABLE ai_sites (
    host text PRIMARY KEY,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','allowed','blocked')),
    name text NOT NULL DEFAULT '',
    attempts integer NOT NULL DEFAULT 1,
    first_at timestamptz NOT NULL DEFAULT now(),
    last_at timestamptz NOT NULL DEFAULT now(),
    decided_by bigint REFERENCES users(id) ON DELETE SET NULL,
    decided_at timestamptz
);
