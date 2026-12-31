import { Pool, type PoolConfig, type QueryResultRow } from "pg"

export interface SqlResult<Row> {
  rows: Row[]
  rowCount: number
}

export interface SqlExecutor {
  query<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<SqlResult<Row>>
}

/**
 * Optional bounds for one transaction. Absent (every product caller) the
 * behaviour is exactly the plain one. When the signal fires or the time runs
 * out, the CONNECTION IS DESTROYED, not merely abandoned: a query in flight
 * ends with an error, the server drops the session, and the pool never gets
 * that client back, so `close()` cannot wait for it.
 */
export interface TransactionOptions {
  readonly signal?: AbortSignal
  readonly abortAfterMs?: number
}

export interface PostgresDatabase extends SqlExecutor {
  transaction<T>(
    operation: (client: SqlExecutor) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T>
  ping(): Promise<boolean>
  close(): Promise<void>
}

export class PgPoolDatabase implements PostgresDatabase {
  private readonly pool: Pool

  /**
   * `log` receives only a fixed line with an allowlisted error code (never a
   * message, which can name a host or a user), at most once per 30 s.
   */
  constructor(
    config: PoolConfig,
    options: { log?: (line: string) => void } = {},
  ) {
    this.pool = new Pool(config)
    // An idle client that the server drops (a restart, an admin shutdown, a
    // network cut) is reported as the pool's 'error' event. Without a listener
    // that event is thrown as an uncaught exception and ends the process; with
    // one the pool simply discards the client and connects again on demand.
    const log = options.log ?? ((line: string) => console.error(line))
    let lastLoggedAt = Number.NEGATIVE_INFINITY
    this.pool.on("error", (error: unknown) => {
      const at = performance.now()
      if (at - lastLoggedAt < 30_000) return
      lastLoggedAt = at
      const raw = (error as { code?: unknown } | null)?.code
      const code =
        typeof raw === "string" && /^[A-Z0-9_]{1,16}$/.test(raw)
          ? raw
          : "UNKNOWN"
      try {
        log(`[peephole] database: an idle connection was lost (code=${code})`)
      } catch {
        // logging never affects the pool
      }
    })
  }

  async query<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    values: readonly unknown[] = [],
  ): Promise<SqlResult<Row>> {
    const result = await this.pool.query<Row>(text, [...values])
    return { rows: result.rows, rowCount: result.rowCount ?? 0 }
  }

  async transaction<T>(
    operation: (client: SqlExecutor) => Promise<T>,
    options: TransactionOptions = {},
  ): Promise<T> {
    const client = await this.pool.connect()
    let destroyed = false
    const destroy = (): void => {
      if (destroyed) return
      destroyed = true
      try {
        client.release(new Error("TRANSACTION_ABORTED"))
      } catch {
        // already gone
      }
    }
    // a destroyed client may still report a late socket error: never an uncaught exception
    client.on("error", () => undefined)
    const timer =
      options.abortAfterMs === undefined
        ? undefined
        : setTimeout(destroy, options.abortAfterMs)
    timer?.unref()
    options.signal?.addEventListener("abort", destroy, { once: true })
    if (options.signal?.aborted) destroy()
    const executor: SqlExecutor = {
      query: async <Row extends QueryResultRow = QueryResultRow>(
        text: string,
        values: readonly unknown[] = [],
      ) => {
        const result = await client.query<Row>(text, [...values])
        return { rows: result.rows, rowCount: result.rowCount ?? 0 }
      },
    }

    try {
      await client.query("BEGIN")
      const result = await operation(executor)
      await client.query("COMMIT")
      return result
    } catch (error) {
      if (!destroyed) await client.query("ROLLBACK").catch(() => undefined)
      throw error
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", destroy)
      if (!destroyed) client.release()
    }
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query("SELECT 1")
      return true
    } catch {
      return false
    }
  }

  async close(): Promise<void> {
    await this.pool.end()
  }
}
