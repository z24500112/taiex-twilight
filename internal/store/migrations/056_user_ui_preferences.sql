-- A member's colour theme for the site (dark, light, or following the
-- device). No row means the member has not chosen: the device's last choice
-- applies, and dark by default.
CREATE TABLE IF NOT EXISTS user_ui_preferences (
    user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    theme text NOT NULL CHECK (theme IN ('dark', 'light', 'system')),
    updated_at timestamptz NOT NULL DEFAULT now()
);
