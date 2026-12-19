-- 通知設定's Telegram and Discord (user, 2026-12-19): a member's channels
-- beside the browsers, the channels each rule sends to, and the codes that
-- link a Telegram chat to a member through the site's own bot.

-- A Telegram chat or a Discord webhook a member sends to. A Telegram chat is
-- reached through the site's bot (via 'site', the bot token in settings) or
-- the member's own bot (via 'own', its token sealed in secret); a Discord
-- webhook's address is sealed in secret. hint is what the page shows instead.
CREATE TABLE notify_channels (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('telegram','discord')),
    via text NOT NULL DEFAULT '' CHECK (via IN ('','site','own')),
    label text NOT NULL DEFAULT '' CHECK (length(label) <= 120),
    secret text NOT NULL DEFAULT '',
    -- The Telegram chat id.
    target text NOT NULL DEFAULT '' CHECK (length(target) <= 64),
    hint text NOT NULL DEFAULT '' CHECK (length(hint) <= 120),
    -- sha256 of the webhook address or of the bot and chat, so one is added once.
    fingerprint text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    last_success_at timestamptz,
    failures integer NOT NULL DEFAULT 0,
    last_error text NOT NULL DEFAULT '',
    disabled_at timestamptz,
    UNIQUE (user_id, fingerprint),
    CHECK ((kind = 'telegram') = (via <> ''))
);
CREATE INDEX notify_channels_by_user ON notify_channels(user_id, id);

-- A code the member opens the site's bot with (t.me/<bot>?start=<code>);
-- the bot's /start <code> links that chat. Valid for ten minutes.
CREATE TABLE notify_telegram_links (
    code text PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    channel_id bigint REFERENCES notify_channels(id) ON DELETE SET NULL
);
CREATE INDEX notify_telegram_links_by_user ON notify_telegram_links(user_id, created_at);

-- The kinds a rule sends to: browser, telegram, discord.
ALTER TABLE notify_rules ADD COLUMN channels jsonb NOT NULL DEFAULT '["browser"]'
    CHECK (jsonb_typeof(channels) = 'array' AND jsonb_array_length(channels) BETWEEN 1 AND 3);
