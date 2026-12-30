-- The months whose tables of revenues MOPS's have been read (revenue-check).
-- The site's source has a company's from about its listing on, and none from
-- the emerging market, so that the growth over the year before was unknown for
-- a year after 231 listings and stopped every backtest that read it. filled is
-- how many months of revenue the tables had and the site lacked.
CREATE TABLE revenue_months(
  month date PRIMARY KEY,
  companies integer NOT NULL,
  filled integer NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now()
);
