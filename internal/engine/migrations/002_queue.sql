-- Multi-workflow consumers need a globally ordered path as well as the
-- workflow-specific index. Exclude terminal rows from both.
CREATE INDEX runs_available ON runs (available_at,id) INCLUDE (workflow)
 WHERE status IN ('queued','scheduled','sleeping','retrying');
