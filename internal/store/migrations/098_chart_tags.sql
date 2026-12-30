-- K線標籤 (user, 2026-12-30): what a member's Pine script writes on candles,
-- shown on the stock page's own charts. The member's browser calculates it;
-- this is only what to calculate and which of its texts to show.
CREATE TABLE chart_tags (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
    -- One from the member's library follows it: saving the script there puts
    -- its new source here too. Once it is deleted there, the last one stays.
    script_id bigint REFERENCES pine_scripts(id) ON DELETE SET NULL,
    source text NOT NULL CHECK (length(source) BETWEEN 1 AND 1048576),
    -- any: a text is shown for the line that contains one of the phrases;
    -- drawn: every text is.
    match text NOT NULL DEFAULT 'any' CHECK (match IN ('any','drawn')),
    phrases jsonb NOT NULL DEFAULT '[]',
    color text NOT NULL,
    timeframes jsonb NOT NULL,
    enabled boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chart_tags_by_user ON chart_tags(user_id, id);
CREATE INDEX chart_tags_by_script ON chart_tags(script_id) WHERE script_id IS NOT NULL;
