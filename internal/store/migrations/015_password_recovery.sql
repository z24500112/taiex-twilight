-- Old links lack a credential-version binding; expire them before adding it.
UPDATE password_resets SET used_at=now() WHERE used_at IS NULL;
ALTER TABLE password_resets ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE password_resets ADD COLUMN auth_version bigint NOT NULL DEFAULT 0;
ALTER TABLE password_resets ADD COLUMN channel text NOT NULL DEFAULT 'admin' CHECK(channel IN ('admin','email'));
ALTER TABLE password_resets ADD COLUMN delivery_state text NOT NULL DEFAULT 'manual' CHECK(delivery_state IN ('manual','sending','sent','failed'));

CREATE TABLE account_mail_queue (
 id bigserial PRIMARY KEY,
 user_id bigint NOT NULL REFERENCES users(id),
 auth_version bigint NOT NULL,
 kind text NOT NULL CHECK(kind IN ('password_reset','password_changed')),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','sent','failed','cancelled')),
 attempts integer NOT NULL DEFAULT 0,
 next_attempt timestamptz NOT NULL DEFAULT now(),
 lease_until timestamptz,
 token_hash text REFERENCES password_resets(token_hash),
 error_code text NOT NULL DEFAULT '',
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX account_mail_queue_ready ON account_mail_queue(next_attempt,id) WHERE state IN ('pending','sending');
CREATE INDEX account_mail_queue_user ON account_mail_queue(user_id,kind,created_at);
