ALTER TABLE users ADD COLUMN otp_status text NOT NULL DEFAULT 'unbound' CHECK (otp_status IN ('unbound','enabled','reset_required'));
ALTER TABLE users ADD COLUMN otp_secret text NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN otp_enabled_at timestamptz;
ALTER TABLE users ADD COLUMN otp_last_step bigint NOT NULL DEFAULT -1;
ALTER TABLE users ADD COLUMN auth_version bigint NOT NULL DEFAULT 1;
ALTER TABLE sessions ADD COLUMN otp_verified_at timestamptz;
ALTER TABLE sessions ADD COLUMN auth_version bigint NOT NULL DEFAULT 0;
DELETE FROM sessions;

CREATE TABLE otp_challenges (
 token_hash text PRIMARY KEY, user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 csrf text NOT NULL, purpose text NOT NULL CHECK(purpose IN ('verify','enroll','replace','recover')),
 secret text NOT NULL DEFAULT '', auth_version bigint NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
 attempts integer NOT NULL DEFAULT 0, used_at timestamptz
);
CREATE INDEX otp_challenges_user ON otp_challenges(user_id);
CREATE INDEX otp_challenges_expiry ON otp_challenges(expires_at);
CREATE TABLE otp_recovery_codes (
 user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 code_hash text NOT NULL, used_at timestamptz, PRIMARY KEY(user_id,code_hash)
);
CREATE TABLE otp_resets (
 token_hash text PRIMARY KEY, user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 auth_version bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL, used_at timestamptz
);
CREATE INDEX otp_resets_user ON otp_resets(user_id);

CREATE TABLE otp_failures (user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX otp_failures_user_time ON otp_failures(user_id,created_at);
