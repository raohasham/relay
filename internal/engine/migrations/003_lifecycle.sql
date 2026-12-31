-- Store an immutable workspace binding in the database. Legacy, populated
-- deployments retain the single-workspace name during upgrade.
CREATE TABLE relay_workspace (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    name text UNIQUE NOT NULL
);
INSERT INTO relay_workspace(name) SELECT 'default'
 WHERE EXISTS (SELECT FROM runs) OR EXISTS (SELECT FROM schedules)
    OR EXISTS (SELECT FROM workers);

-- Preserve submission identity across hot storage, archive and expiry.
CREATE TABLE submission_keys (
    key_hash bytea PRIMARY KEY,
    request_hash bytea NOT NULL,
    run_id uuid NOT NULL DEFAULT gen_random_uuid()
);
INSERT INTO submission_keys
 SELECT sha256(convert_to(request_key,'UTF8')),request_hash,id
 FROM runs WHERE request_key IS NOT NULL;

CREATE INDEX runs_archive_candidates ON runs(finished_at,id)
 WHERE status IN ('completed','canceled');
CREATE TABLE run_archives (
    id uuid PRIMARY KEY,
    archived_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    snapshot jsonb NOT NULL,
    history jsonb NOT NULL
);
CREATE INDEX archives_recent ON run_archives(archived_at DESC,id DESC);
