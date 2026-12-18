-- A member's columns of a page's table other than the market list (which
-- keeps user_market_columns): each column's key and whether it shows, in the
-- member's order, for the page named (daytrade: 當沖). The page's fixed
-- columns are not listed. No row means the page's default arrangement.
CREATE TABLE IF NOT EXISTS user_table_columns (
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    page text NOT NULL,
    columns jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, page)
);
