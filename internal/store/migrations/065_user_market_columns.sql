-- A member's columns of the market list (市場篩選 and 自選股): each column's
-- key and whether it shows, in the member's order. The stock column is always
-- first and is not listed. No row means the site's default arrangement.
CREATE TABLE IF NOT EXISTS user_market_columns (
    user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    columns jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
