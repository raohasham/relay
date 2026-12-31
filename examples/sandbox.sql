-- Optional visualization fixtures. Only run in a dedicated empty demo database.
\set ON_ERROR_STOP on
BEGIN;
DO $$
BEGIN
 IF current_database() NOT LIKE '%\_demo' OR EXISTS(SELECT FROM runs) THEN
  RAISE EXCEPTION 'Use an empty database ending in _demo';
 END IF;
END $$;

SELECT setseed(0.72);
WITH traffic AS MATERIALIZED (
 SELECT i, (99+42*sin(i/3.4)+26*cos(i/1.6)+64*random()+37*sin(i/7.0))::int volume
 FROM generate_series(0,71) i
), jobs AS MATERIALIZED (
 SELECT gen_random_uuid() id, now()-(i*1200+random()*1165+22)*interval '1 second' created,
 (ARRAY['process-order','sync-inventory','send-welcome-email','generate-report','deliver-webhook','resize-image','backup-database'])[1+floor(random()*7)::int] name,
 random()<0.012 failed, random()<0.12 retry,
 (250+random()*3500+900*(1+cos(i/4))) *interval '1 ms' duration,
 'worker-0'||(1+floor(random()*3))::int worker
 FROM traffic CROSS JOIN LATERAL generate_series(1,traffic.volume) seq
)
INSERT INTO runs(id,workflow,created_at,started_at,available_at,finished_at,worker,input,output,status,attempt,max_attempts,next_step,error)
 SELECT id,name,created,created+interval '15 ms',created,created+duration,worker,
 jsonb_build_object('sample',true,'reference',left(id::text,8)),
 CASE WHEN failed THEN NULL ELSE '{"ok":true}'::jsonb END,
 CASE WHEN failed THEN 'dead' ELSE 'completed' END,
 CASE WHEN failed THEN 3 WHEN retry THEN 2 ELSE 1 END,3,CASE WHEN failed THEN 1 ELSE 2 END,
 CASE WHEN failed THEN 'Upstream service timed out' ELSE '' END FROM jobs;
INSERT INTO steps(run_id,position,name,kind,status,output,started_at,finished_at)
 SELECT id,0,'validate','run','completed','{"valid":true}',started_at,started_at+interval '90 ms' FROM runs
 UNION ALL SELECT id,1,workflow,'run',CASE WHEN status='dead' THEN 'failed' ELSE 'completed' END,output,started_at+interval '100 ms',finished_at FROM runs;
INSERT INTO events(run_id,kind,message,created_at)
 SELECT id,'enqueued',workflow,created_at FROM runs
 UNION ALL SELECT id,'claimed',worker,started_at FROM runs
 UNION ALL SELECT id,'checkpoint','validate',started_at+interval '90 ms' FROM runs
 UNION ALL SELECT id,'retrying','Upstream service timed out',started_at+interval '99 ms' FROM runs WHERE attempt>1
 UNION ALL SELECT id,status,error,finished_at FROM runs;
COMMIT;
