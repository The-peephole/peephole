/** Process-local coordination only; callers own the actual allocator and cleanup. */
export interface AdmissionClock {
  now(): number
  setTimeout(callback: () => void, milliseconds: number): unknown
  clearTimeout(handle: unknown): void
}

export interface AdmissionRequest {
  /** Image plus outside bytes not yet represented by the durable allocator. */
  diskBytes: number
  /** Additional future growth, not already measured resident memory. */
  memoryBytes: number
  /** Absolute job deadline, on the injected monotonic clock. */
  deadline: number
  /** Independent admission wait cutoff; never extended by retries. */
  waitDeadline?: number
  minimumExecutionMs: number
  signal: AbortSignal
}

export interface AdmissionSnapshot {
  pendingDiskBytes: number
  reservedMemoryBytes: number
  request: Readonly<AdmissionRequest>
}

export interface AdmissionProbes {
  disk(snapshot: AdmissionSnapshot): Promise<boolean>
  memory(snapshot: AdmissionSnapshot): Promise<boolean>
}

export interface AdmissionToken {
  /** Check immediately before starting allocation; closed gates invalidate unstarted work. */
  assertCanAllocate(): void
  /** Called only once the allocator's durable accounting covers this allocation. */
  markDiskDurable(): void
  /** Clean means no resource owned by this token remains; uncertainty closes the gate. */
  release(clean: boolean): void
}

export class AdmissionError extends Error {
  constructor(readonly reason: "aborted" | "timeout" | "closed") {
    super(`Resource admission ${reason}`)
    this.name = "AdmissionError"
  }
}

type Ticket = {
  request: AdmissionRequest
  resolve: (token: AdmissionToken) => void
  reject: (error: AdmissionError) => void
  onAbort: () => void
  timer: unknown
  done: boolean
}

/** FIFO, one asynchronous decision at a time. Not a host-wide reservation. */
export class ResourceAdmissionGate {
  private readonly tickets: Ticket[] = []
  private pendingDiskBytes = 0
  private reservedMemoryBytes = 0
  private revision = 0
  private pumping = false
  private closed = false
  private poll: unknown | undefined

  constructor(
    private readonly probes: AdmissionProbes,
    private readonly clock: AdmissionClock,
    private readonly policy: { pollMs: number; probeTimeoutMs: number },
  ) {
    positive(policy.pollMs)
    positive(policy.probeTimeoutMs)
  }

  acquire(request: AdmissionRequest): Promise<AdmissionToken> {
    nonnegative(request.diskBytes)
    nonnegative(request.memoryBytes)
    nonnegative(request.minimumExecutionMs)
    if (
      !Number.isFinite(request.deadline) ||
      (request.waitDeadline !== undefined &&
        !Number.isFinite(request.waitDeadline))
    )
      throw new RangeError("Invalid deadline")
    if (this.closed) return Promise.reject(new AdmissionError("closed"))
    if (request.signal.aborted)
      return Promise.reject(new AdmissionError("aborted"))
    const remaining = admissionCutoff(request) - this.clock.now()
    if (remaining <= 0) return Promise.reject(new AdmissionError("timeout"))
    return new Promise((resolve, reject) => {
      const ticket: Ticket = {
        request: { ...request },
        resolve,
        reject,
        done: false,
        onAbort: () => this.finish(ticket, "aborted"),
        timer: undefined,
      }
      ticket.timer = this.clock.setTimeout(
        () => this.finish(ticket, "timeout"),
        remaining,
      )
      request.signal.addEventListener("abort", ticket.onAbort, { once: true })
      this.tickets.push(ticket)
      if (request.signal.aborted) this.finish(ticket, "aborted")
      this.wake()
    })
  }

  /** Shutdown or uncertain cleanup: refuse all present and future requests. */
  close(): void {
    this.closed = true
    if (this.poll !== undefined) this.clock.clearTimeout(this.poll)
    this.poll = undefined
    for (const ticket of [...this.tickets]) this.finish(ticket, "closed")
  }

  private finish(ticket: Ticket, reason: AdmissionError["reason"]): void {
    if (ticket.done) return
    ticket.done = true
    this.clock.clearTimeout(ticket.timer)
    ticket.request.signal.removeEventListener("abort", ticket.onAbort)
    const index = this.tickets.indexOf(ticket)
    if (index >= 0) this.tickets.splice(index, 1)
    ticket.reject(new AdmissionError(reason))
    this.wake()
  }

  private wake(): void {
    if (this.closed) return
    if (this.poll !== undefined) this.clock.clearTimeout(this.poll)
    this.poll = undefined
    if (!this.pumping && this.tickets.length > 0) void this.pump()
  }

  private async pump(): Promise<void> {
    this.pumping = true
    try {
      while (!this.closed && this.tickets.length > 0) {
        const ticket = this.tickets[0]
        if (!ticket) break
        const request = ticket.request
        if (request.signal.aborted) {
          this.finish(ticket, "aborted")
          continue
        }
        if (this.clock.now() >= admissionCutoff(request)) {
          this.finish(ticket, "timeout")
          continue
        }
        const disk = this.pendingDiskBytes + request.diskBytes
        const memory = this.reservedMemoryBytes + request.memoryBytes
        if (!Number.isSafeInteger(disk) || !Number.isSafeInteger(memory)) {
          this.close()
          break
        }
        const snapshot: AdmissionSnapshot = {
          pendingDiskBytes: this.pendingDiskBytes,
          reservedMemoryBytes: this.reservedMemoryBytes,
          request,
        }
        const revision = this.revision
        const allowed = await this.probe(snapshot)
        if (ticket.done || this.closed || this.tickets[0] !== ticket) continue
        if (request.signal.aborted) {
          this.finish(ticket, "aborted")
          continue
        }
        if (this.clock.now() >= admissionCutoff(request)) {
          this.finish(ticket, "timeout")
          continue
        }
        if (revision !== this.revision) continue
        if (!allowed) {
          this.poll = this.clock.setTimeout(() => {
            this.poll = undefined
            this.wake()
          }, this.policy.pollMs)
          break
        }
        this.pendingDiskBytes = disk
        this.reservedMemoryBytes = memory
        this.tickets.shift()
        ticket.done = true
        this.clock.clearTimeout(ticket.timer)
        request.signal.removeEventListener("abort", ticket.onAbort)
        let durable = false
        let released = false
        ticket.resolve({
          assertCanAllocate: () => {
            if (this.closed || released || durable)
              throw new AdmissionError("closed")
          },
          markDiskDurable: () => {
            if (released || durable)
              throw new Error("Invalid disk reservation transition")
            durable = true
            this.pendingDiskBytes -= request.diskBytes
            this.revision += 1
            this.wake()
          },
          release: (clean) => {
            if (released) throw new Error("Admission token already released")
            released = true
            if (!clean) {
              this.close()
              return
            }
            if (!durable) this.pendingDiskBytes -= request.diskBytes
            this.reservedMemoryBytes -= request.memoryBytes
            this.revision += 1
            this.wake()
          },
        })
      }
    } finally {
      this.pumping = false
      if (!this.closed && this.tickets.length > 0 && this.poll === undefined)
        this.wake()
    }
  }

  private async probe(snapshot: AdmissionSnapshot): Promise<boolean> {
    let timer: unknown
    try {
      return await Promise.race([
        Promise.allSettled([
          Promise.resolve().then(() => this.probes.disk(snapshot)),
          Promise.resolve().then(() => this.probes.memory(snapshot)),
        ]).then(
          ([disk, memory]) =>
            disk?.status === "fulfilled" &&
            disk.value === true &&
            memory?.status === "fulfilled" &&
            memory.value === true,
        ),
        new Promise<boolean>((resolve) => {
          timer = this.clock.setTimeout(() => {
            this.close()
            resolve(false)
          }, this.policy.probeTimeoutMs)
        }),
      ])
    } catch {
      return false
    } finally {
      if (timer !== undefined) this.clock.clearTimeout(timer)
    }
  }
}

/** Reserve execution time from the job deadline, not from the wait budget. */
export function admissionCutoff(
  request: Pick<
    AdmissionRequest,
    "deadline" | "waitDeadline" | "minimumExecutionMs"
  >,
): number {
  return Math.min(
    request.deadline - request.minimumExecutionMs,
    request.waitDeadline ?? Infinity,
  )
}

function nonnegative(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError("Invalid admission quantity")
}
function positive(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new RangeError("Invalid admission duration")
}
