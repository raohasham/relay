-- One opaque digest per step. A checkpoint supersedes its begin receipt.
-- No backfill is needed for clients that predate acknowledged retries.
ALTER TABLE steps ADD COLUMN receipt bytea;
