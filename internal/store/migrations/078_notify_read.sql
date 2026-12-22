-- 通知歷史 can mark pushes read (user, 2026-12-21: "通知歷史沒辦法已讀通知"):
-- the top bar's count is the member's unread pushes, not the day's. Pushes
-- before today, and test pushes, start read; today's rule pushes start
-- unread, as the count showed them.
ALTER TABLE notify_deliveries ADD COLUMN read_at timestamptz;
UPDATE notify_deliveries SET read_at = created_at
 WHERE rule_id IS NULL OR date < (now() AT TIME ZONE 'Asia/Taipei')::date;
CREATE INDEX notify_deliveries_unread ON notify_deliveries(user_id) WHERE read_at IS NULL;
