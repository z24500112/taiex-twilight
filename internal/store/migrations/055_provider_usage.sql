-- FinMind counts a member's requests over the last 60 minutes, not by the
-- clock hour: with the downloads stopped at 02:23 on 2026-12-09 its count
-- fell from 2,469 at 02:31 to 2,041 at 02:37, as the requests of 01:31–01:37
-- left the window. The budget keeps this site's requests by the minute and
-- admits a request while the last 60 minutes stay under the limit.
-- external holds requests the source reports and this site did not make
-- (the member's own queries, another tool with the same token).
CREATE TABLE IF NOT EXISTS provider_usage (
    id text NOT NULL,
    minute timestamptz NOT NULL,
    live integer NOT NULL DEFAULT 0,
    background integer NOT NULL DEFAULT 0,
    external integer NOT NULL DEFAULT 0,
    PRIMARY KEY (id, minute)
);
-- Until the first provider test reads the source's own count, assume the
-- clock hour's counter was all spent in the last minute.
INSERT INTO provider_usage(id, minute, external)
SELECT id, date_trunc('minute', now()), used FROM provider_budget
WHERE hour = date_trunc('hour', now()) AND used > 0
ON CONFLICT DO NOTHING;
