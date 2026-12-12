-- A member's 選股範本, 策略 and Pine 腳本 stay their own until they share
-- one: shared_at is when they switched sharing on, and every active member
-- then sees the item and can copy it into their own.
ALTER TABLE screeners ADD COLUMN shared_at timestamptz;
ALTER TABLE strategies ADD COLUMN shared_at timestamptz;
ALTER TABLE pine_scripts ADD COLUMN shared_at timestamptz;

-- A deleted strategy leaves the member's lists but keeps its versions, so
-- the backtests run on them still open.
ALTER TABLE strategies ADD COLUMN deleted_at timestamptz;

CREATE INDEX screeners_shared ON screeners(shared_at DESC, id DESC) WHERE shared_at IS NOT NULL;
CREATE INDEX strategies_shared ON strategies(shared_at DESC, id DESC) WHERE shared_at IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX pine_scripts_shared ON pine_scripts(shared_at DESC, id DESC) WHERE shared_at IS NOT NULL;
