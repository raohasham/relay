-- Legacy workers may already be running handlers at upgrade time.
ALTER TABLE runs ADD COLUMN claim_confirmed boolean NOT NULL DEFAULT true;
