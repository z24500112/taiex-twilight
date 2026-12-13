package httpapi

// fillProgress is the SQL of the data fills a backtest queued and waits on
// (its params' dependencies): how many, how many have finished and how many
// of those failed; null for a job without any. job names the jobs row. A
// fill still running, queued, waiting or paused is what the backtest waits
// for (research.Worker).
func fillProgress(job string) string {
	return `CASE WHEN jsonb_typeof(` + job + `.params->'dependencies')='array' THEN (SELECT jsonb_build_object('total',count(*),
		'done',count(*) FILTER (WHERE d.state NOT IN ('running','queued','waiting','paused')),
		'failed',count(*) FILTER (WHERE d.state IN ('failed','needs_input'))) FROM jobs d
		WHERE d.id IN (SELECT jsonb_array_elements_text(` + job + `.params->'dependencies')::bigint)) END`
}
