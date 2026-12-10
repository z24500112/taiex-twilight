-- 外投本比: the net buying of the foreign investors (with the foreign
-- dealers) and the investment trusts over the last 1, 5, 10 and 20 market
-- days as a share of the issued shares, and its rank among the listed stocks
-- of both exchanges on that day (1 = the largest). Each day's buying and
-- selling are cut to whole lots first, as on the charts; lotsN is that net in
-- lots and issued the issued shares in force that day. A period is NULL until
-- every one of its days has the institutions' figures of both exchanges.
CREATE TABLE foreign_trust_ranks (
 symbol text NOT NULL,
 date date NOT NULL,
 issued bigint NOT NULL,
 lots1 bigint, lots5 bigint, lots10 bigint, lots20 bigint,
 ratio1 double precision, ratio5 double precision, ratio10 double precision, ratio20 double precision,
 rank1 integer, rank5 integer, rank10 integer, rank20 integer,
 PRIMARY KEY (symbol, date)
);
CREATE INDEX foreign_trust_ranks_date ON foreign_trust_ranks (date);

-- The days computed, each with what its figures were read from: a day whose
-- signature no longer matches is computed again with the days after it.
CREATE TABLE foreign_trust_rank_days (
 date date PRIMARY KEY,
 signature text NOT NULL,
 row_count integer NOT NULL,
 computed_at timestamptz NOT NULL DEFAULT now()
);
