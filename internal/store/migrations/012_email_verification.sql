-- Do not merge accounts with conflicting addresses. Resolve any conflict before deploying.
CREATE UNIQUE INDEX users_email_lower_unique ON users(lower(email)) WHERE email IS NOT NULL;
ALTER TABLE users ADD COLUMN email_verified_at timestamptz;
-- Existing accounts remain accessible; all new public registrations set this to true.
ALTER TABLE users ADD COLUMN email_verification_required boolean NOT NULL DEFAULT false;
CREATE TABLE email_challenges (
 token_hash text PRIMARY KEY,
 user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 email text NOT NULL,
 csrf text NOT NULL,
 code_hash text NOT NULL,
 auth_version bigint NOT NULL,
 attempts integer NOT NULL DEFAULT 0,
 delivery_state text NOT NULL DEFAULT 'pending',
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 used_at timestamptz
);
CREATE INDEX email_challenges_user_created ON email_challenges(user_id,created_at);
CREATE TABLE mail_settings (
 id integer PRIMARY KEY CHECK(id=1),
 enabled boolean NOT NULL DEFAULT false,
 from_email text NOT NULL DEFAULT '',
 from_name text NOT NULL DEFAULT '暮盤',
 token_encrypted text NOT NULL DEFAULT '',
 updated_at timestamptz NOT NULL DEFAULT now(),
 last_test_at timestamptz,
 last_test_ok boolean
);
INSERT INTO mail_settings(id) VALUES(1);
