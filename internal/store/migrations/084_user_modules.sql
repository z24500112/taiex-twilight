-- 策略優化模組 (user, 2026-12-24): which of the optional modules a member has
-- turned on. No row, or a module not in it: off.
CREATE TABLE user_modules (
    user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    value jsonb NOT NULL DEFAULT '{}',
    updated_at timestamptz NOT NULL DEFAULT now()
);
