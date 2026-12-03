CREATE TABLE email_changes (
 id text PRIMARY KEY,
 user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 session_hash text NOT NULL,
 auth_version bigint NOT NULL,
 email text NOT NULL,
 code_hash text NOT NULL,
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 delivery_state text NOT NULL DEFAULT 'pending',
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 used_at timestamptz
);
CREATE INDEX email_changes_user_created ON email_changes(user_id,created_at DESC);
CREATE UNIQUE INDEX email_changes_active_user ON email_changes(user_id) WHERE used_at IS NULL;
