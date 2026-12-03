ALTER TABLE users ADD COLUMN display_name text NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN role text NOT NULL DEFAULT 'member' CHECK(role IN ('admin','member'));
ALTER TABLE users ADD COLUMN status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','active','rejected','suspended'));
ALTER TABLE users ADD COLUMN reviewed_by bigint REFERENCES users(id);
ALTER TABLE users ADD COLUMN reviewed_at timestamptz;
ALTER TABLE users ADD COLUMN review_reason text NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
UPDATE users SET display_name=username,status='active',role='admin';
CREATE UNIQUE INDEX users_username_folded ON users(lower(username));
CREATE TABLE password_resets (
 token_hash text PRIMARY KEY, user_id bigint NOT NULL REFERENCES users(id),
 created_by bigint NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL, used_at timestamptz
);
CREATE INDEX password_resets_user ON password_resets(user_id);
CREATE TABLE member_audit (
 id bigserial PRIMARY KEY, actor_id bigint REFERENCES users(id), user_id bigint NOT NULL REFERENCES users(id),
 action text NOT NULL, reason text NOT NULL DEFAULT '', before_value jsonb, after_value jsonb,
 created_at timestamptz NOT NULL DEFAULT now()
);
