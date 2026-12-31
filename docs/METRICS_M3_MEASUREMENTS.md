# Metrics M3: portable cost of the HTTP and admission instrumentation

Script: `scripts/perf/m3HttpBench.ts`. Raw samples and hashes outside the repository (`C:\dev\evidence\peephole\P5-METRICS-M3\`).

## Environment and method

Windows 11, Intel i7-9700F x8, Node v22.16.0, `--expose-gc`, a developer workstation with other processes running (not a production host). A synthetic API
(`NodePreviewApiServer` with a stub handler, `/healthz`) on loopback, 8 keep-alive clients, 0.5 s warm-up then 6 s measured, six blocks per condition in alternating
order (off/on, on/off), three independent script runs (about 100 s each). "On" attaches the real observer over a real registry. Observer cost alone: 200,000
`started` + `completed` pairs after 20,000 warm-up pairs, in 20 samples. No sandbox, no database, no real traffic mix.

## Results (3 runs)

| Item | Result |
| --- | --- |
| Observer calls alone, per request (route classification with a URL parse, one counter, one histogram, two gauge writes) | median 1.5-1.6 us, p95 1.6-1.7 us, max 1.7-1.8 us |
| Requests per second, off / on (median of 6 blocks per run) | 7549-7691 / 6933-7129 (on lower by 7-8% in all three runs) |
| Latency p50, off / on | 1.00-1.01 ms / 1.07-1.10 ms |
| Latency p99, off / on | 1.39-1.44 ms / 1.47-1.55 ms |
| Event-loop delay p99 (10 ms floor of the sampler) | 10.52-10.54 ms / 10.53-10.58 ms |

## What this shows, and what it does not

- The instrumentation is measurable on a stub API that does almost no work: about 7-8% fewer requests per second and about 0.07 ms more latency per request in these
  runs. The observer's own calls (1.5-1.6 us) explain only a small part; the rest is per-request listener and closure work in the server. This is **not** "no cost".
- The run-to-run noise of this machine is large: an extra probe (not kept) with the three variants none / no-op observer / real observer showed 6,900-8,900 requests per second
  inside the *same* variant, so a single figure of a few percent is within noise; the three runs here agree in direction and size, which is why it is reported as observed.
- On the real API each request also authenticates and queries a database, so the relative cost there is expected to be much smaller, but that is not measured here.
- Memory: the registry holds a fixed set of cells (no growth with traffic: label values are closed sets, tested). Heap behaviour under sustained traffic was **not** measured here.
- Not measured and left to the integration verification after M4: cost with the real API and workers, the whole exposition at 353 series under scrape load, long-run memory.
- These figures were taken at `42b40ed`. The clock-failure handling added to `observeRequest` afterwards (two guarded clock reads instead of one unguarded pair) was not re-measured; the 7-8% observation and the noise described above stand as recorded, and are neither a confirmed drop nor a statement of no cost.
