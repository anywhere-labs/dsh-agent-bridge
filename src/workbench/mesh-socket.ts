import { CLOUD } from './paths.js'

/** Text WebSocket surface consumed by meshcall/web. One ordered writer and one streaming reader. */
export class MeshSocket {
  readyState: number = WebSocket.CONNECTING
  onopen?: () => void
  onmessage?: (event: MessageEvent<string>) => void
  onclose?: (event: CloseEvent) => void
  private readonly abort = new AbortController()
  private id?: string
  private writer = Promise.resolve()

  constructor(url: string | URL) {
    void this.read(String(url)).catch(() => this.finish(1006))
  }

  private async request(data: object, signal?: AbortSignal) {
    const res = await fetch(CLOUD, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(data), signal: signal ?? null, cache: 'no-store',
    })
    if (!res.ok) throw new Error('AA Router unavailable')
    return res
  }

  private async read(url: string) {
    const res = await this.request({ kind: 'open', url }, this.abort.signal)
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
    let pending = ''
    try {
      while (!this.abort.signal.aborted) {
        const { value, done } = await reader.read()
        if (done) break
        const lines = (pending + value).split('\n')
        pending = lines.pop()!
        for (const line of lines) {
          if (this.abort.signal.aborted) return
          const item = JSON.parse(line)
          if (item.id) {
            this.id = item.id
            this.readyState = WebSocket.OPEN
            this.onopen?.()
          } else if (typeof item.data === 'string') {
            this.onmessage?.(new MessageEvent('message', { data: item.data }))
          } else {
            this.finish(item.code, item.reason)
            return
          }
        }
      }
      this.finish(1006)
    } finally {
      await reader.cancel().catch(() => {})
    }
  }

  send(data: string) {
    if (this.readyState !== WebSocket.OPEN) throw new Error('AA Router closed')
    this.writer = this.writer.then(async () => {
      if (!this.abort.signal.aborted) {
        const res = await this.request({ kind: 'send', id: this.id, data }, this.abort.signal)
        await res.text()
      }
    }).catch(() => this.finish(1006))
  }

  close() {
    if (this.readyState >= WebSocket.CLOSING) return
    this.readyState = WebSocket.CLOSING
    void this.writer.then(() => this.finish(1000))
  }

  private finish(code: number, reason = '') {
    if (this.readyState === WebSocket.CLOSED) return
    this.readyState = WebSocket.CLOSED
    if (this.id && !this.abort.signal.aborted && code === 1000) {
      void this.request({ kind: 'close', id: this.id }).then(res => res.text()).catch(() => {})
    }
    this.abort.abort()
    this.onclose?.(new CloseEvent('close', { code, reason, wasClean: code === 1000 }))
  }
}
