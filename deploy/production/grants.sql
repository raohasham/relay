-- Run as the migration owner in the dedicated workspace database.
-- Supply the new, unprivileged login via psql -v runtime_role=relay_runtime.
\set ON_ERROR_STOP on
BEGIN;
GRANT USAGE ON SCHEMA public TO :"runtime_role";
GRANT SELECT ON public.relay_workspace, public.relay_migrations TO :"runtime_role";
GRANT SELECT, INSERT ON public.submission_keys, public.events TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE ON public.steps TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON public.runs, public.schedules, public.workers TO :"runtime_role";
GRANT SELECT, INSERT, DELETE ON public.run_archives TO :"runtime_role";
-- Purging uses SELECT ... FOR UPDATE SKIP LOCKED, which requires UPDATE
-- on at least one column. Keep IDs, snapshots and history read-only.
GRANT UPDATE (archived_at) ON public.run_archives TO :"runtime_role";
COMMIT;
