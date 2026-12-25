-- 通知管理 (user, 2026-12-26): an administrator sees every member's browsers,
-- Telegram chats and Discord webhooks and can stop one. That is kept apart
-- from disabled_at, which a member's own test or registration takes back.
ALTER TABLE notify_channels ADD COLUMN stopped_at timestamptz,
    ADD COLUMN stopped_by bigint REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE notify_subscriptions ADD COLUMN stopped_at timestamptz,
    ADD COLUMN stopped_by bigint REFERENCES users(id) ON DELETE SET NULL;
