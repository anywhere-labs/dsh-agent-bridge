// Included in the AA desktop export only. Connector calls use a single host-owned local Mesh.
import { MeshCallError, type MeshCallRpc, type CallOptions, type RpcDuplex } from "meshcall/web"

const endpoint = "/api/agents-anywhere/agent-bridge/workbench/local"

async function request(data: object, signal?: AbortSignal) {
  const res = await fetch(endpoint, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data), signal: signal ?? null,
  })
  if (!res.ok) throw MeshCallError.fromCode("unavailable", "Connector unavailable")
  return res
}

interface Reply<T> {
  value: T
  error?: { code: string; message: string; details?: Record<string, unknown>; retryable?: boolean }
}

function unpack<T>(item: Reply<T>): T {
  if (item.error) throw MeshCallError.fromCode(item.error.code, item.error.message, item.error)
  return item.value
}

export function localRpc(device: string, defaults: CallOptions = {}): MeshCallRpc {
  function call(service: string, method: string, params: unknown, opts?: CallOptions) {
    const { timeoutMs, idleTimeoutMs, idempotencyKey, metadata } = { ...defaults, ...opts }
    return { device, service, method, params, timeoutMs, idleTimeoutMs, idempotencyKey, metadata }
  }

  function stream<Input, Output>(duplex: boolean, args: object, signal?: AbortSignal): RpcDuplex<Input, Output> {
    const id = crypto.randomUUID()
    const controller = new AbortController()
    const cancel = async () => controller.abort()
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const response = request({ ...args, kind: duplex ? "duplex" : "stream", id }, combined)
    void response.catch(() => {})
    async function* read() {
      const reader = (await response).body!.pipeThrough(new TextDecoderStream()).getReader()
      let pending = ""
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          const lines = (pending + value).split("\n")
          pending = lines.pop()!
          for (const line of lines) if (line) yield unpack(JSON.parse(line)) as Output
        }
      } finally {
        await reader.cancel().catch(() => {})
      }
    }
    const iterator = read()
    return {
      trailers: {}, cancel, [Symbol.asyncIterator]() { return this },
      next: () => iterator.next(),
      return: async () => { await cancel(); return iterator.return(undefined) },
      async send(item) { await response; await request({ kind: "send", id, item }, combined) },
      async closeSend() { await response; await request({ kind: "end", id }, combined) },
    }
  }

  return {
    async unary<Request, Response>(service: string, method: string, params: Request, opts?: CallOptions) {
      return unpack<Response>(await (await request({ ...call(service, method, params, opts), kind: "unary" }, opts?.signal ?? defaults.signal)).json())
    },
    serverStream(service, method, params, opts) {
      return stream(false, call(service, method, params, opts), opts?.signal ?? defaults.signal)
    },
    duplex(service, method, params, opts) {
      return stream(true, call(service, method, params, opts), opts?.signal ?? defaults.signal)
    },
    async clientStream<Request, Item, Response>(service: string, method: string, params: Request, source: AsyncIterable<Item>, opts?: CallOptions) {
      const items = []
      for await (const item of source) items.push(item)
      return unpack<Response>(await (await request({ ...call(service, method, params, opts), kind: "upload", items }, opts?.signal ?? defaults.signal)).json())
    },
    withOptions(options) {
      return localRpc(device, { ...defaults, ...options })
    },
    async close() {},
  }
}
