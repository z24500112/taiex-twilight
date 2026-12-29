-- 櫃買中心「個股本益比」日報沒有列出的股票與日子：那天官方沒有公布本益比、股價淨值比與殖利率，回測用到
-- 這三項的條件當天不成立、不進場。只限使用者核准的 3718 中光電投控與 4442 竣邦-KY（2026-12-30）；其他股票缺這些數字仍然擋下回測。
CREATE TABLE valuation_unpublished(
  symbol text NOT NULL,
  date date NOT NULL,
  listed integer NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(symbol,date)
);
