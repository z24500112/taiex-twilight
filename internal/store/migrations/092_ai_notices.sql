-- AI 連線 (user, 2026-12-28): a member is told when an AI is connected and when one is
-- cut off, by mail and wherever 通知設定 reaches them. Written with the change itself.
CREATE TABLE ai_notices (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    connection_id bigint REFERENCES ai_connections(id) ON DELETE SET NULL,
    event text NOT NULL CHECK (event IN ('connected','removed')),
    title text NOT NULL,
    body text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    -- The notification service took it up, and what it recorded of it.
    told_at timestamptz,
    delivery_id bigint
);
CREATE INDEX ai_notices_waiting ON ai_notices(id) WHERE told_at IS NULL;

ALTER TABLE account_mail_queue DROP CONSTRAINT account_mail_queue_kind_check;
ALTER TABLE account_mail_queue ADD CONSTRAINT account_mail_queue_kind_check CHECK (kind IN ('password_reset','password_changed','ai_notice'));
ALTER TABLE account_mail_queue ADD COLUMN notice_id bigint REFERENCES ai_notices(id) ON DELETE CASCADE;
