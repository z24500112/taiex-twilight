-- 盤後總覽's news (user, 2026-12-20): 投顧新聞 (台股) and 國際新聞 (全世界),
-- each from two feeds, read every ten minutes by the market worker
-- (internal/news). Only the headline, a short summary where the source gives
-- one and the link are kept; the article stays at its source.

-- One headline of one feed: advisor (Google 新聞「投顧 台股」), tw (鉅亨網
-- 台股盤勢與台股新聞), world_finance (鉅亨網 國際政經與美股雷達) or world
-- (Google 新聞「國際」). external_id is 鉅亨網's news id or Google's link.
-- stocks are the listed stocks the source tags, [{symbol,name}].
CREATE TABLE news_items (
    id bigserial PRIMARY KEY,
    feed text NOT NULL CHECK (feed IN ('advisor','tw','world_finance','world')),
    external_id text NOT NULL CHECK (length(external_id) <= 2000),
    title text NOT NULL CHECK (length(title) <= 400),
    summary text NOT NULL DEFAULT '' CHECK (length(summary) <= 600),
    url text NOT NULL CHECK (length(url) <= 2000),
    publisher text NOT NULL DEFAULT '' CHECK (length(publisher) <= 120),
    published_at timestamptz NOT NULL,
    stocks jsonb NOT NULL DEFAULT '[]',
    fetched_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (feed, external_id)
);
CREATE INDEX news_items_by_feed ON news_items(feed, published_at DESC);

-- How each feed's last read went: the page says when it was last updated,
-- and a short reason when it has not been for a while.
CREATE TABLE news_feeds (
    feed text PRIMARY KEY CHECK (feed IN ('advisor','tw','world_finance','world')),
    last_attempt_at timestamptz,
    last_success_at timestamptz,
    last_error text NOT NULL DEFAULT '' CHECK (length(last_error) <= 200),
    item_count integer NOT NULL DEFAULT 0
);
