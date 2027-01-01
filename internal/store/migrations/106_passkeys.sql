-- 通行密鑰 (user, 2027-01-02): a member signs in with a fingerprint, a face or the
-- screen lock in place of the password and the code, which both stay as they are.

-- What a device knows the member by: random, as the specification asks, so a
-- lost device does not tell who it belonged to. Made with the first passkey.
ALTER TABLE users ADD COLUMN passkey_user bytea UNIQUE;
-- 「不再提醒」 on the reminder after signing in with the password.
ALTER TABLE users ADD COLUMN passkey_hint_off boolean NOT NULL DEFAULT false;

CREATE TABLE passkeys (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential_id bytea NOT NULL UNIQUE,
    public_key bytea NOT NULL,
    sign_count bigint NOT NULL DEFAULT 0,
    -- The kind of password manager or device, and how it can be reached.
    aaguid bytea NOT NULL,
    transports text[] NOT NULL DEFAULT '{}',
    backup_eligible boolean NOT NULL,
    backup_state boolean NOT NULL,
    name text NOT NULL CHECK (name <> ''),
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz
);
CREATE INDEX passkeys_user ON passkeys(user_id);

-- What a device was asked to sign. Each is taken away when it is answered.
CREATE TABLE passkey_challenges (
    challenge_hash text PRIMARY KEY,
    purpose text NOT NULL CHECK (purpose IN ('login','add','confirm')),
    -- Who asked, and from which sign-in; nobody is known yet at 'login'.
    user_id bigint REFERENCES users(id) ON DELETE CASCADE,
    session_hash text NOT NULL DEFAULT '',
    session jsonb NOT NULL,
    expires_at timestamptz NOT NULL,
    CHECK (purpose = 'login' OR user_id IS NOT NULL AND session_hash <> '')
);
CREATE INDEX passkey_challenges_expiry ON passkey_challenges(expires_at);
CREATE INDEX passkey_challenges_user ON passkey_challenges(user_id);

-- The passkey a sign-in was made with: taking the passkey away ends it.
ALTER TABLE sessions ADD COLUMN passkey_id bigint REFERENCES passkeys(id) ON DELETE CASCADE;
CREATE INDEX sessions_passkey ON sessions(passkey_id) WHERE passkey_id IS NOT NULL;

-- A passkey added or removed is told the way an AI connected or cut off is.
ALTER TABLE ai_notices ADD COLUMN topic text NOT NULL DEFAULT 'ai' CHECK (topic IN ('ai','passkey'));
