# P3 preparation — what observability exists today (inventory only)

Read from the source on `main`; nothing here is implemented or changed. P3 (observability) has not started.

| Area | What exists | Gap |
| --- | --- | --- |
| Logging | `console.info/error/log` with a `[peephole]` prefix in `services/production/server.ts` (startup, shutdown, worker-loop `onError`, cleanup retry); `services/preview-api/githubGateway.ts` takes a `log` option; control planes log recognised GitHub upstream failures with safe metadata only | unstructured text, no levels or correlation ids, no request id on HTTP, only a handful of call sites |
| Error hooks | every worker loop accepts `onError(error)` (preview, backend runtime, full-stack); the loops swallow by default | only wired to `console.error`; nothing aggregated |
| Safe diagnostics | `services/backend-runtime-api/diagnostics.ts`: fixed enumerations of failure stages and cleanup codes (never exception text or output) | backend runtime only; static and full-stack previews expose just `errorCode` |
| Durable state | PostgreSQL rows: `peephole_preview_jobs` (`status`, `cache_status`, `created_at`, `updated_at`, `error_code`), the queue (`attempts`, `lease_*`), quota counters, `peephole_fullstack_*` | phase timing and queue wait are derivable by query but not recorded per phase |
| Health | `GET /healthz` (liveness) and `GET /readyz` in `services/preview-api/nodeHttpServer.ts`; `/readyz` answers `{ready}` from database, disk admission headroom, worker heartbeat, maintenance liveness and shutdown (`services/production/readiness.ts`) | reasons only in the log as fixed check names; no metrics endpoint on main; an opt-in loopback `/metrics` is in Draft (M2, `docs/METRICS_DESIGN.md`); readiness: `docs/READINESS_DESIGN.md` |
| Metrics | `services/preview-worker/workerMetrics.ts` (P3B-1): in-process counters and fixed-bucket histograms over `WorkerLogEvent`, pure `snapshot()`; wired in production by `services/production/workerObservability.ts` (P3A-1d): the same sink writes each event as a JSON line and feeds the aggregator, and a snapshot line is written on graceful shutdown | no export endpoint, no readiness endpoint |
| Tracing | none | no trace context across API → queue → worker → sandbox |
| Measurement tooling (not product) | `scripts/perf/p1bBench.ts`: timing decorators on every port, a timing `ProcessRunner`, per-job context, host samplers (CPU, PSI, disk, dirty pages) | useful as a model for which spans/metrics matter; test hosts only |
| Safety constraints for any future logging | never log secrets, tokens, user environment values, archive contents or raw process output | to be encoded as a redaction/allowlist rule before adding fields |

Suggested first questions for P3 (not decided): which of job latency per phase, queue wait, cache reuse count, sandbox
allocations, disk pressure and cleanup failures are needed first; whether to add a request/job correlation id before
any exporter; and a readiness endpoint distinct from `/healthz`.
