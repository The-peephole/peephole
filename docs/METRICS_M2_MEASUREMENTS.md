# Metrics M2: portable cost measurements

Script: `scripts/perf/m2MetricsBench.ts`. Raw samples and hashes are kept outside the repository
(`C:\dev\evidence\peephole\P5-METRICS-M2\`: `bench-raw-{1,2,3}.json`, console logs, `SHA256SUMS.txt`).

## Environment and method

- Windows 11 (10.0.26300), Intel i7-9700F x8, 24 GiB, Node v22.16.0, `--expose-gc`. A developer workstation with other
  processes running, **not** a production host. No gVisor, no WSL, no database, loopback only.
- Three independent script runs (about 150 s each). Per run: warm-up before every timed section (50-500 iterations),
  then 300-3000 repetitions; times by `process.hrtime.bigint`; percentiles by nearest rank; per-section figures below are
  the range of the three runs' medians/p99.
- ON/OFF: a synthetic API-like loopback server (`/healthz`, 4 keep-alive clients) for 6 s after a 0.5 s warm-up, five blocks
  per condition with the condition order rotated each block (so no condition is always first or last): `off`,
  `on_1hz` (one scrape per second), `on_20hz`. The busy worker snapshot has 1000 recorded events. Event-loop delay by
  `monitorEventLoopDelay` (10 ms resolution, so its floor is about 10 ms).
- Memory: `heapUsed` after a forced GC at checkpoints every 2000 scrapes (8 checkpoints, 16000 scrapes), 3 repeats per run.

## Results

| Item | Result (3 runs) |
| --- | --- |
| Registry creation, own 4 series | median 14 us, p99 36-46 us |
| Registry over the whole catalogue / trusted renderer creation | 43-44 us / 14 us (once at start, only when on) |
| Retained heap per registry (own series) | about 6.7 KB |
| Exposition size (155 series), idle / active / extreme | 11,806 / 11,898 / 13,756 bytes (cap 96 KiB) |
| Snapshot to exposition pipeline (adapter, combine, trusted render), idle / active / extreme | median 144-148 / 146 / 165-170 us; p99 336-368 / 336-352 / 396-428 us |
| One sequential HTTP scrape (client round trip, loopback, new connection) | median 0.83-0.85 ms, p99 1.2-2.7 ms |
| API `/healthz` latency, off vs on_1hz vs on_20hz (median of 5 block medians) | p50 0.465-0.470 / 0.464-0.469 / 0.467-0.480 ms; p99 0.75-0.77 / 0.76-0.78 / 1.09-1.14 ms |
| Event-loop delay p99 (10 ms floor) | 10.25-10.27 / 10.27 / 10.49-10.52 ms |

## What this shows, and what it does not

- A scrape costs about 0.15 ms of event-loop time for rendering plus HTTP handling; at 1 Hz the API latency and loop delay
  were indistinguishable from off. At 20 scrapes per second (20x the usual interval) the API p99 rose by about 0.3-0.4 ms and
  the loop-delay p99 by about 0.25 ms: a real but small cost, which is why a concurrency limit and a loopback-only listener exist.
- Memory: in each run the first repeat grew about 22-24 KB per 1000 scrapes (warm-up of caches and JIT after 2 starts), the second
  about 2.5-3.5 KB, the third between -0.8 and +0.7 KB per 1000 scrapes. The trend flattens, but 16000 scrapes per repeat on
  one machine is **not** a proof of "no leak"; the claim is limited to "no growth was observed over this measurement". A
  long soak on the real host is part of the follow-up plan.
- GC noise: heap numbers are taken after a forced GC; allocation figures per pipeline in the raw data are approximate. Timings
  include GC pauses that happened to fall in the samples (visible as the p99 tails).
- The synthetic API is not the product: a real API handler does far more work per request, so relative overhead there is smaller,
  while contention with real workers, database and sandbox processes is **not** measured here.

## Needs the real host (follow-up, `docs/METRICS_DESIGN.md` 11.5)

Scrape cost while real jobs run; RSS and heap of the real production process over hours; behaviour under the real worker event
rate; the real listener table (`ss`) and external unreachability; shutdown with a held scrape; R0-R3 verdicts with metrics on.
