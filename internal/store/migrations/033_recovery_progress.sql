-- A source revision can settle a waiting item without another download.
-- Repair only counters on finished recovery jobs whose items are all terminal.
UPDATE jobs j SET done=j.total
WHERE j.params->>'purpose' LIKE 'intraday-recovery%'
 AND j.state IN ('completed','completed_with_errors') AND j.done<>j.total
 AND j.total=(SELECT count(*) FROM job_items i WHERE i.job_id=j.id
              HAVING count(*) FILTER(WHERE i.state IN ('pending','running'))=0);
