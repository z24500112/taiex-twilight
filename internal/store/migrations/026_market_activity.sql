-- Market-wide index activity is independent of price bars. Price corrections
-- must never withdraw sampled activity or replace it with placeholder zeroes.
CREATE TABLE market_activity (
 product text NOT NULL CHECK (product IN ('TAIEX','TPEX')),
 trading_date date NOT NULL, session text NOT NULL DEFAULT 'day',
 start_time timestamptz NOT NULL,
 source_kind text NOT NULL CHECK (source_kind IN ('official','sampled')),
 payload jsonb NOT NULL,
 revision bigint NOT NULL DEFAULT nextval('market_revision_seq'),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(product,trading_date,session,start_time,source_kind)
);

-- Legacy index snapshots were stored in lots (unlike individual-stock shares).
-- Preserve their sampling timestamps and uncertainty; never infer money from price.
INSERT INTO market_activity(product,trading_date,session,start_time,source_kind,payload)
SELECT CASE symbol WHEN '001' THEN 'TAIEX' ELSE 'TPEX' END,date,'day',minute,'sampled',
 jsonb_build_object('product',CASE symbol WHEN '001' THEN 'TAIEX' ELSE 'TPEX' END,
 'trading_date',date,'session','day','start',minute,'source','sampled',
 'market_volume',CASE WHEN NOT missing AND volume>=0 THEN volume::numeric*1000 END,
 'market_amount',CASE WHEN NOT missing AND amount>=0 THEN amount END,
 'missing',CASE WHEN missing OR volume IS NULL THEN '["既有採樣量缺少連續觀測","既有採樣未保存成交金額"]'::jsonb
 ELSE '["既有採樣未保存成交金額"]'::jsonb END,
 'first_observed_at',first_at,'last_observed_at',last_at)
FROM sampled_minutes WHERE symbol IN ('001','101') AND session='regular'
 AND (minute AT TIME ZONE 'Asia/Taipei')::time BETWEEN time '09:00' AND time '13:30'
ON CONFLICT DO NOTHING;
