package httpapi

import (
	"context"
	"fmt"
	"strconv"
)

func (s *Server) pipelineRows(ctx context.Context) ([]map[string]any, error) {
	return s.S.JSON(ctx, `WITH roots AS (
 SELECT id,params,created_at FROM jobs WHERE kind='daily' AND pipeline_id=id ORDER BY id DESC LIMIT 3
 ) SELECT jsonb_build_object('id',r.id,'date',r.params->>'end','created_at',r.created_at,
 'first_pass_complete',coalesce((SELECT finished_at IS NOT NULL FROM postclose_days WHERE day=(r.params->>'end')::date),false),
 'deferred',gaps.total,'next_retry',gaps.next_retry,'retry_reason',gaps.reason,
 'published',publication.published,'available',publication.available,'last_published',publication.last_published,
 'stages',(SELECT COALESCE(jsonb_agg(to_jsonb(st)||to_jsonb(outcomes) ORDER BY CASE stage WHEN 'core' THEN 0 WHEN 'analysis' THEN 1 ELSE 2 END),'[]') FROM (
 SELECT stage,sum(total) total,sum(done) done,sum(failed) failed,count(*) jobs,
 count(*) FILTER(WHERE state IN ('completed','completed_with_errors')) completed,
 count(*) FILTER(WHERE state='running') running,
 count(*) FILTER(WHERE state='paused') paused,
 count(*) FILTER(WHERE state='needs_input') needs_input,
 count(*) FILTER(WHERE state='waiting') waiting,max(parallelism) parallelism,
 min(COALESCE(started_at,created_at)) started_at,max(updated_at) updated_at,
 array_agg(id ORDER BY id) job_ids FROM jobs a WHERE pipeline_id=r.id GROUP BY stage) st CROSS JOIN LATERAL (
 SELECT count(*) FILTER(WHERE i.state IN ('no_data','unavailable','failed')) gaps,
 count(*) FILTER(WHERE i.state='no_trades') no_trades,
 count(*) FILTER(WHERE i.state='skipped') skipped
 FROM job_items i WHERE i.job_id=ANY(st.job_ids) AND i.state IN ('no_data','unavailable','failed','no_trades','skipped')
 )outcomes))
 FROM roots r CROSS JOIN LATERAL (
 SELECT count(*) AS total,min(i.next_run) AS next_retry,(array_agg(i.message ORDER BY i.next_run,i.id))[1] AS reason
 FROM job_items i WHERE i.state IN ('pending','running') AND i.retry_kind IN ('source_missing','publication','calculation')
 AND (i.job_id IN (SELECT id FROM jobs WHERE pipeline_id=r.id
 UNION SELECT job_id FROM dataset_schedule_runs WHERE target_date=(r.params->>'end')::date
 UNION SELECT j.id FROM jobs j WHERE j.params->>'purpose'='chip-market-daily' AND j.params->>'end'=r.params->>'end'
 UNION SELECT m.job_id FROM market_schedule_runs m JOIN jobs j ON j.id=m.job_id
 WHERE m.date=(r.params->>'end')::date AND j.params->>'purpose'=m.dataset AND j.params->>'end'=r.params->>'end')
 OR EXISTS(SELECT 1 FROM release_repair_links l JOIN job_items orig ON orig.id=l.source_item_id
 JOIN jobs src ON src.id=orig.job_id WHERE l.repair_item_id=i.id AND
 (src.pipeline_id=r.id OR (src.params->>'purpose' IN ('chip-market-daily','current-analysis','auto-analysis') AND src.params->>'end'=r.params->>'end')
 OR EXISTS(SELECT 1 FROM dataset_schedule_runs sr WHERE sr.job_id=src.id AND sr.target_date=(r.params->>'end')::date)))
 OR EXISTS(SELECT 1 FROM postclose_shared_items x WHERE x.day=(r.params->>'end')::date AND x.job_id=i.job_id
 AND i.symbol=x.symbol AND i.dataset=x.item_dataset AND x.item_day BETWEEN i.start_date AND i.end_date AND (x.exact_item_id IS NULL OR x.exact_item_id=i.id)))
 )gaps CROSS JOIN LATERAL (
 SELECT count(*) available,count(g.created_at) published,max(g.created_at) last_published
 FROM prices p JOIN instruments inst USING(symbol)
 LEFT JOIN LATERAL(SELECT created_at FROM signals WHERE symbol=p.symbol AND date=p.date AND profile='finmind'
 AND rule_id=(SELECT max(id) FROM rules) ORDER BY revision DESC LIMIT 1) g ON true
 WHERE p.date=(r.params->>'end')::date AND inst.kind='stock'
 )publication ORDER BY r.id DESC`)
}

func (s *Server) enrichJob(ctx context.Context, j map[string]any) error {
	id, e := strconv.ParseInt(fmt.Sprint(j["id"]), 10, 64)
	if e != nil {
		return e
	}
	rows, e := s.S.JSON(ctx, `SELECT jsonb_build_object('running',count(*) FILTER(WHERE state='running'),
 'fetched',count(*) FILTER(WHERE state='fetched'),'gaps',count(*) FILTER(WHERE state IN ('no_data','unavailable','failed')),
 'fetch_ms',COALESCE(sum(fetch_ms),0),'save_ms',COALESCE(sum(save_ms),0)) FROM job_items WHERE job_id=$1`, id)
	if e != nil {
		return e
	}
	j["processing"] = rows[0]
	deps, e := s.S.JSON(ctx, `SELECT jsonb_build_object('id',p.id,'kind',p.kind,'stage',p.stage,'state',p.state,'message',p.message) FROM job_dependencies d JOIN jobs p ON p.id=d.prerequisite_id WHERE d.job_id=$1 ORDER BY p.id`, id)
	if e != nil {
		return e
	}
	j["prerequisites"] = deps
	related, e := s.S.JSON(ctx, `SELECT jsonb_build_object('id',id,'kind',kind,'stage',stage,'state',state,'done',done,'total',total) FROM jobs WHERE pipeline_id=(SELECT pipeline_id FROM jobs WHERE id=$1) OR id=(SELECT (checkpoint->>'merged_into')::bigint FROM jobs WHERE id=$1) OR id IN (
 SELECT repair.job_id FROM job_items orig JOIN release_repair_links l ON orig.id=l.source_item_id JOIN job_items repair ON repair.id=l.repair_item_id WHERE orig.job_id=$1)
 ORDER BY id`, id)
	if e != nil {
		return e
	}
	j["related_jobs"] = related
	return nil
}
