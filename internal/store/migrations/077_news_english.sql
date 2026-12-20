-- 盤後總覽's news gets 英文媒體 (user, 2026-12-21): CNBC, BBC, MarketWatch,
-- Investing.com, 紐約時報 and 衛報, in a feed of its own beside the others.
ALTER TABLE news_items DROP CONSTRAINT news_items_feed_check,
    ADD CONSTRAINT news_items_feed_check CHECK (feed IN ('advisor','tw','world_finance','world','english'));
ALTER TABLE news_feeds DROP CONSTRAINT news_feeds_feed_check,
    ADD CONSTRAINT news_feeds_feed_check CHECK (feed IN ('advisor','tw','world_finance','world','english'));
