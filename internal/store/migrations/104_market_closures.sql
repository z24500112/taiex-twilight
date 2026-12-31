-- 股市行事曆 (user, 2026-12-31): the days the stock market is closed and why,
-- for the page and the notices. The exchange's yearly schedule and its
-- typhoon notices; the site's own calendars keep what they had of past days.
CREATE TABLE market_closures (
    date date PRIMARY KEY,
    -- 'open' is a trading day the schedule names: the first and the last one
    -- of the year or before 春節.
    kind text NOT NULL CHECK (kind IN ('holiday','new_year','settlement','disaster','open')),
    -- A day is 'expected' to be closed once 臺北市 stops work, until the
    -- exchange says so.
    state text NOT NULL DEFAULT 'confirmed' CHECK (state IN ('confirmed','expected')),
    name text NOT NULL,
    note text NOT NULL DEFAULT '',
    source text NOT NULL CHECK (source IN ('twse-schedule','twse-news','dgpa')),
    url text NOT NULL DEFAULT '',
    announced_at timestamptz,
    fetched_at timestamptz NOT NULL DEFAULT now()
);
-- The typhoon days since 2021, from the exchange's notices.
INSERT INTO market_closures(date,kind,name,note,source,url,announced_at) VALUES
 ('2023-08-03','disaster','卡努颱風','臺北市停止上班，證交所公告全日休市','twse-news','https://www.twse.com.tw/zh/about/news/news/content.html?ff80808189aab60c0189b6422b640089','2023-08-02T20:38:00+08:00'),
 ('2024-07-24','disaster','凱米颱風','臺北市停止上班，證交所公告全日休市','twse-news','https://www.twse.com.tw/zh/about/news/news/content.html?8a8216d6906d4d340190df83a7bd0171','2024-07-23T20:11:00+08:00'),
 ('2024-07-25','disaster','凱米颱風','臺北市停止上班，證交所公告全日休市','twse-news','https://www.twse.com.tw/zh/about/news/news/content.html?8a8216d6906d4d340190e4a4f0c80175','2024-07-24T20:08:00+08:00'),
 ('2024-10-02','disaster','山陀兒颱風','臺北市停止上班，證交所公告全日休市','twse-news','https://www.twse.com.tw/zh/about/news/news/content.html?8a8216d69236c2e301924806d6ae004f','2024-10-01T20:19:00+08:00'),
 ('2024-10-03','disaster','山陀兒颱風','臺北市停止上班，證交所公告全日休市','twse-news','https://www.twse.com.tw/zh/about/news/news/content.html?8a8216d69236c2e301924d23912f0053','2024-10-02T20:09:00+08:00'),
 ('2024-10-31','disaster','康芮颱風','臺北市停止上班，證交所公告全日休市','twse-news','https://www.twse.com.tw/zh/about/news/news/content.html?8a8216d69236c2e30192dd5179d70328','2024-10-30T20:05:00+08:00'),
 ('2026-07-10','disaster','巴威颱風','臺北市停止上班，證交所公告全日休市','twse-news','https://www.twse.com.tw/zh/about/news/news/content.html?8a8216d69ef76943019f46cb86bf0111','2026-07-09T20:11:00+08:00'),
 ('2026-10-23','disaster','薔琵颱風','臺北市停止上班，證交所公告全日休市','twse-news','https://www.twse.com.tw/zh/about/news/news/content.html?8a8216d6a0fa351b01a1638507a10203','2026-10-22T20:10:00+08:00');

-- The exchanges' own lists of the coming ex-dates.
CREATE TABLE dividend_forecasts (
    market text NOT NULL CHECK (market IN ('twse','tpex')),
    symbol text NOT NULL,
    date date NOT NULL,
    -- 息, 權 or 權息.
    kind text NOT NULL,
    name text NOT NULL,
    cash numeric,
    stock numeric,
    fetched_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (market, symbol, date)
);
CREATE INDEX dividend_forecasts_by_symbol ON dividend_forecasts(symbol, date);

-- A member is told once of a closure: of a typhoon's day by its date, of a
-- holiday by its first weekday without trading.
CREATE TABLE closure_notices (
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date date NOT NULL,
    kind text NOT NULL CHECK (kind IN ('disaster','holiday')),
    delivery_id bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, date, kind)
);
ALTER TABLE notify_task_choices DROP CONSTRAINT notify_task_choices_kind_check;
ALTER TABLE notify_task_choices ADD CONSTRAINT notify_task_choices_kind_check CHECK (kind IN ('screening','backtest','pine_notify','disposition','reminder','closure'));
