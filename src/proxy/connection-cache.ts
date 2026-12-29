/** Share one business connection per managed Connector lifetime, including concurrent opens. */
export function createConnectionCache<T extends { close(): Promise<void> }>(
  connect: () => Promise<T>,
  getEpoch: () => number | undefined,
) {
  let cached: { epoch: number | undefined; pending: Promise<T>; connection?: T } | undefined

  const close = async () => {
    const conn = cached?.connection
    cached = undefined
    if (conn) await conn.close().catch(() => undefined)
  }

  const getConnection = async (signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted) {
      throw (signal.reason instanceof Error ? signal.reason : new Error('Aborted'))
    }
    const epoch = getEpoch()
    if (cached && cached.epoch !== epoch) void close()
    if (cached) return await cached.pending

    const pending: Promise<T> = connect().then((conn) => {
      // A restart or disposal can race discovery. Never publish a retired
      // connection, even if nobody has requested the replacement yet.
      if (cached?.pending !== pending || getEpoch() !== epoch) {
        void conn.close().catch(() => undefined)
        throw new Error('Connector changed while connecting')
      }
      cached.connection = conn
      return conn
    }).catch((error: unknown) => {
      if (cached?.pending === pending) cached = undefined
      throw error
    })
    cached = { epoch, pending }
    return await pending
  }

  return {
    getConnection,
    resetConnection(conn: T) {
      if (cached?.connection === conn) void close()
    },
    close,
  }
}
