-- Singleflight claim for the static job queue (docs/SINGLEFLIGHT_DESIGN.md 5.1). Additive and inert on its own:
-- nothing reads or writes the claim until the lease arbitration is switched on (PEEPHOLE_QUEUE_SINGLEFLIGHT=1).
--
-- singleflight_key is set ONLY by a worker that leases a row with the arbitration on, and only to that job's
-- cache key (64 lowercase hex). The partial unique index constrains ONLY such claimed rows that are currently
-- leased (expired or not): at most one leased row may claim a key. Rows without a claim (every existing row,
-- every row leased with the feature off or by an older version) are never constrained, so creating the index
-- cannot fail on existing data and cannot affect any running job.
--
-- Claim lifecycle: the claim lives exactly as long as the lease. A trigger clears it whenever a row LEAVES the
-- leased state (release, cancel, ... by ANY version of the code, including one that knows nothing about the
-- column), so a released row can never carry a stale claim into a later lease by a worker that does not write
-- the claim (feature off, older version), where the index would turn it into a spurious unique violation.
-- A recovery (leased -> leased) keeps the claim; an acknowledge deletes the row.
--
-- Idempotent, and safe when several processes run it at the same moment: every migration is re-run at startup.
ALTER TABLE peephole_preview_queue
  ADD COLUMN IF NOT EXISTS singleflight_key text;

DO $mig$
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
    BEGIN
      ALTER TABLE peephole_preview_queue
        ADD CONSTRAINT peephole_preview_queue_singleflight_key_shape
        CHECK (singleflight_key IS NULL OR singleflight_key ~ '^[0-9a-f]{64}$');
    EXCEPTION WHEN duplicate_object THEN
      NULL;
    END;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_proc AS proc
    JOIN pg_namespace AS nsp ON nsp.oid = proc.pronamespace
    WHERE nsp.nspname = current_schema()
      AND proc.proname = 'peephole_preview_queue_release_claim'
  ) THEN
    BEGIN
      CREATE FUNCTION peephole_preview_queue_release_claim() RETURNS trigger
      LANGUAGE plpgsql AS $fn$
      BEGIN
        IF OLD.status = 'leased' AND NEW.status <> 'leased' THEN
          NEW.singleflight_key := NULL;
        END IF;
        RETURN NEW;
      END
      $fn$;
    EXCEPTION WHEN duplicate_function THEN
      NULL;
    END;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_trigger AS trg
    WHERE trg.tgname = 'peephole_preview_queue_release_claim'
      AND trg.tgrelid = 'peephole_preview_queue'::regclass
  ) THEN
    BEGIN
      CREATE TRIGGER peephole_preview_queue_release_claim
        BEFORE UPDATE OF status ON peephole_preview_queue
        FOR EACH ROW
        EXECUTE FUNCTION peephole_preview_queue_release_claim();
    EXCEPTION WHEN duplicate_object THEN
      NULL;
    END;
  END IF;
END
$mig$;

CREATE UNIQUE INDEX IF NOT EXISTS peephole_preview_queue_singleflight_claim
  ON peephole_preview_queue (singleflight_key)
  WHERE singleflight_key IS NOT NULL AND status = 'leased';
