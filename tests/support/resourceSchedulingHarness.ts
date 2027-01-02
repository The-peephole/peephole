import {
  AdmissionError,
  ResourceAdmissionGate,
  type AdmissionClock,
  type AdmissionOutcome,
  type AdmissionToken,
} from "../../services/preview-worker/resourceAdmission"

export type SyntheticOutcome =
  "ready" | "shortage" | "aborted" | "timeout" | "closed" | "cleanup_failed"
export interface SyntheticReport {
  readonly outcome: SyntheticOutcome
  readonly attempts: number
  readonly queueWaitMs: null
  readonly admissionWaitMs: number
  readonly elapsedMs: number
}
export interface SyntheticRun {
  readonly started: Promise<void>
  readonly done: Promise<SyntheticReport>
  finish(): void
}

/**
 * Deterministic fake allocator and real local gate. Does not execute a repository,
 * contact PostgreSQL or claim a physical-host measurement. All quantities are
 * synthetic. PostgreSQL queue and Singleflight coverage is a separate CI suite.
 */
export class ResourceSchedulingHarness {
  readonly events: AdmissionOutcome[] = []
  private readonly gate: ResourceAdmissionGate | undefined
  private active = 0
  private diskUsed = 0
  peakActive = 0
  peakDisk = 0
  private firstStartedAt: number | undefined
  private lastFinishedAt: number | undefined
  readonly reports: SyntheticReport[] = []
  memoryAvailable = true
  diskAvailable = true
  probeFault = false
  cleanupFault = false

  constructor(
    readonly enabled: boolean,
    private readonly clock: AdmissionClock,
    readonly diskCapacity: number,
    readonly diskReserve: number,
  ) {
    if (enabled) {
      this.gate = new ResourceAdmissionGate(
        {
          disk: async (s) => {
            if (this.probeFault) throw new Error("synthetic probe failure")
            return (
              this.diskAvailable &&
              this.diskCapacity - this.diskUsed - this.diskReserve >=
                s.pendingDiskBytes + s.request.diskBytes
            )
          },
          memory: async (s) =>
            this.memoryAvailable &&
            s.reservedMemoryBytes + s.request.memoryBytes <= 2,
        },
        clock,
        { pollMs: 10, probeTimeoutMs: 50 },
      )
      this.gate.setObserver({
        waiting: () => undefined,
        outcome: (event) => this.events.push(event),
        waited: () => undefined,
      })
    }
  }

  start(signal: AbortSignal = new AbortController().signal): SyntheticRun {
    const begin = this.clock.now()
    this.firstStartedAt ??= begin
    let admittedAt = begin
    let entered!: () => void
    let finish!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const held = new Promise<void>((resolve) => {
      finish = resolve
    })
    const done = (async (): Promise<SyntheticReport> => {
      let outcome: SyntheticOutcome
      let token: AdmissionToken | undefined
      try {
        token = await this.gate?.acquire({
          diskBytes: 1,
          memoryBytes: 1,
          deadline: begin + 100,
          minimumExecutionMs: 10,
          signal,
        })
        admittedAt = this.clock.now()
        token?.assertCanAllocate()
        if (signal.aborted) throw new AdmissionError("aborted")
        if (
          !this.diskAvailable ||
          this.diskCapacity - this.diskUsed - this.diskReserve < 1
        ) {
          token?.release(true)
          token = undefined
          outcome = "shortage"
        } else {
          this.diskUsed += 1
          this.active += 1
          this.peakActive = Math.max(this.peakActive, this.active)
          this.peakDisk = Math.max(this.peakDisk, this.diskUsed)
          token?.markDiskDurable()
          entered()
          await held
          if (this.cleanupFault) {
            token?.release(false)
            token = undefined
            outcome = "cleanup_failed"
          } else {
            this.active -= 1
            this.diskUsed -= 1
            token?.release(true)
            token = undefined
            outcome = "ready"
          }
        }
      } catch (error) {
        token?.release(true)
        if (!(error instanceof AdmissionError)) throw error
        outcome = error.reason
        admittedAt = this.clock.now()
      }
      const report: SyntheticReport = {
        outcome,
        attempts: 1,
        queueWaitMs: null,
        admissionWaitMs: this.enabled ? admittedAt - begin : 0,
        elapsedMs: this.clock.now() - begin,
      }
      this.reports.push(report)
      this.lastFinishedAt = this.clock.now()
      return report
    })()
    return { started, done, finish }
  }

  get resources(): { active: number; diskUsed: number } {
    return { active: this.active, diskUsed: this.diskUsed }
  }
  summary() {
    const total = this.reports.length
    const ready = this.reports.filter(
      (report) => report.outcome === "ready",
    ).length
    const elapsed =
      this.firstStartedAt === undefined || this.lastFinishedAt === undefined
        ? 0
        : this.lastFinishedAt - this.firstStartedAt
    return {
      total,
      ready,
      successRate: total === 0 ? null : ready / total,
      shortageFailures: this.reports.filter(
        (report) =>
          report.outcome === "shortage" || report.outcome === "timeout",
      ).length,
      syntheticThroughputPerSecond:
        elapsed > 0 ? (ready * 1000) / elapsed : null,
      peakActive: this.peakActive,
      peakDisk: this.peakDisk,
      resources: this.resources,
      admissionWaitMs: this.reports.map((report) => report.admissionWaitMs),
      endToEndMs: this.reports.map((report) => report.elapsedMs),
      queueWaitMs: null,
      attempts: this.reports.map((report) => report.attempts),
    }
  }
  close(): void {
    this.gate?.close()
  }
}
