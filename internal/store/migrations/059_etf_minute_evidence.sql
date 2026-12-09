-- ETFs' FinMind tape counts lots like listed common shares (0050, 00937B,
-- 006201 and 00930 on 2026-12-08 match the official minute files minute by
-- minute): look again at the ETF days the evidence sweep left as not
-- applicable.
UPDATE minute_evidence_checks c SET next_check=now()
FROM instruments i WHERE i.symbol=c.symbol AND i.kind='etf' AND c.status='not_applicable';
