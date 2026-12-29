-- 核對過證交所與櫃買中心融資融券清單的日子。兩份清單列出當天所有可以融資融券的證券；沒列的上市櫃
-- 股票當天不能融資融券，餘額就是 0（使用者 2026-12-30 同意）。gaps 是清單有列、本站卻還沒有資料的
-- 股票：那是真的缺資料，不能當成 0。
CREATE TABLE margin_days(
  date date PRIMARY KEY,
  twse integer NOT NULL,
  tpex integer NOT NULL,
  gaps text[] NOT NULL DEFAULT '{}',
  checked_at timestamptz NOT NULL DEFAULT now()
);
