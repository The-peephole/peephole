-- Singleflight claim for the static job queue (docs/SINGLEFLIGHT_DESIGN.md 5.1). Additive and inert on its own:
-- nothing reads or writes the column until the lease arbitration is switched on (PEEPHOLE_QUEUE_SINGLEFLIGHT=1).
--
-- singleflight_key is set ONLY by a worker that leases a row with the arbitration on, and only to that job's
-- cache key (64 lowercase hex). The partial unique index constrains ONLY such claimed rows that are currently
-- leased (expired or not): at most one leased row may claim a key. Rows without a claim (every existing row,
-- every row leased with the feature off or by an older version) are never constrained, so creating the index
-- cannot fail on existing data and cannot affect any running job. Idempotent: every migration is re-run at startup.
ALTER TABLE peephole_preview_queue
  ADD COLUMN IF NOT EXISTS singleflight_key text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS con
    JOIN pg_class AS rel ON rel.oid = con.conrelid
    JOIN pg_namespace AS nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = current_schema()
      AND rel.relname = 'peephole_preview_queue'
      AND con.conname = 'peephole_preview_queue_singleflight_key_shape'
  ) THEN
    ALTER TABLE peephole_preview_queue
      ADD CONSTRAINT peephole_preview_queue_singleflight_key_shape
      CHECK (singleflight_key IS NULL OR singleflight_key ~ '^[0-9a-f]{64}$');
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS peephole_preview_queue_singleflight_claim
  ON peephole_preview_queue (singleflight_key)
  WHERE singleflight_key IS NOT NULL AND status = 'leased';
