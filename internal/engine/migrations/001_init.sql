CREATE TABLE schedules (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workflow text NOT NULL,
    expression text NOT NULL,
    input jsonb NOT NULL,
    max_attempts int NOT NULL CHECK (max_attempts BETWEEN 1 AND 100),
    next_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX schedules_due ON schedules(next_at);

CREATE TABLE runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workflow text NOT NULL,
    input jsonb NOT NULL,
    output jsonb,
    status text NOT NULL CHECK (status IN ('queued','scheduled','running','sleeping','retrying','completed','dead','canceled')),
    next_step int NOT NULL DEFAULT 0,
    history_bytes bigint NOT NULL DEFAULT 0,
    attempt int NOT NULL DEFAULT 1 CHECK (attempt >= 1),
    max_attempts int NOT NULL CHECK (max_attempts BETWEEN 1 AND 100),
    error text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    finished_at timestamptz,
    available_at timestamptz NOT NULL,
    worker text,
    lease uuid,
    lease_until timestamptz,
    schedule_id uuid,
    request_key text UNIQUE,
    request_hash bytea,
    CHECK ((status = 'running') = (lease IS NOT NULL)),
    CHECK ((lease IS NULL) = (lease_until IS NULL)),
    CHECK ((status IN ('completed','dead','canceled')) = (finished_at IS NOT NULL))
);
CREATE INDEX runs_claim ON runs(workflow, available_at, id)
    WHERE status IN ('queued','scheduled','sleeping','retrying');
CREATE INDEX runs_expired ON runs(lease_until) WHERE status='running';
CREATE INDEX runs_recent ON runs(created_at DESC,id DESC);
CREATE INDEX runs_status ON runs(status,created_at DESC,id DESC);
CREATE INDEX runs_workflow ON runs(workflow,created_at DESC,id DESC);

CREATE TABLE steps (
    run_id uuid NOT NULL REFERENCES runs ON DELETE CASCADE,
    position int NOT NULL CHECK (position BETWEEN 0 AND 511),
    name text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('run','sleep')),
    status text NOT NULL CHECK (status IN ('running','sleeping','completed','failed','canceled')),
    duration_ms bigint,
    output jsonb,
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    PRIMARY KEY(run_id,position)
);

CREATE TABLE events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    run_id uuid NOT NULL REFERENCES runs ON DELETE CASCADE,
    kind text NOT NULL,
    message text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX events_run ON events(run_id,id);

CREATE TABLE workers (
    id text PRIMARY KEY,
    workflows text[] NOT NULL,
    concurrency int NOT NULL,
    seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX workers_seen ON workers(seen_at);
