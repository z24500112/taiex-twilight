-- 自動備份 (user, 2027-01-02): what scripts/backup/backup.sh made, and when.
CREATE TABLE backup_runs (
    id bigserial PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('daily','weekly')),
    state text NOT NULL DEFAULT 'running' CHECK (state IN ('running','done','failed')),
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    -- In the backup folder: weekly/2027-01-03.
    path text NOT NULL DEFAULT '',
    bytes bigint NOT NULL DEFAULT 0,
    error text NOT NULL DEFAULT '',
    -- When the administrators were told that it failed.
    told_at timestamptz
);
CREATE INDEX backup_runs_by_kind ON backup_runs(kind, started_at DESC);

-- The administrators are told once that there has been no backup since one.
CREATE TABLE backup_notices (
    kind text NOT NULL CHECK (kind IN ('daily','weekly')),
    since timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (kind, since)
);
