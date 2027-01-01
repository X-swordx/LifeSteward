import { vi } from 'vitest'

export function makeUser(permissions: string[]) {
  return {
    userId: 'u1',
    username: 'zhangsan',
    realName: '张三',
    roles: [] as string[],
    permissions,
  }
}

export interface SseEvent {
  type: string
  [key: string]: unknown
}

export interface SseHandle {
  response: Response
  push: (event: SseEvent | string) => void
  close: () => void
  aborted: () => boolean
}

export function createSseResponse(
  events: Array<SseEvent | string> = [],
  options: { keepOpen?: boolean; onAbort?: () => void } = {},
): SseHandle {
  const encoder = new TextEncoder()
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null
  let closed = false
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl
      for (const event of events) {
        const payload =
          typeof event === 'string' ? event : `data: ${JSON.stringify(event)}\n\n`
        ctrl.enqueue(encoder.encode(payload))
      }
      if (!options.keepOpen) {
        ctrl.enqueue(encoder.encode('data: [DONE]\n\n'))
        ctrl.close()
        closed = true
      }
    },
  })
  const response = new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
  return {
    response,
    push(event) {
      if (closed || !controller) return
      const payload =
        typeof event === 'string' ? event : `data: ${JSON.stringify(event)}\n\n`
      try {
        controller.enqueue(encoder.encode(payload))
      } catch {
        /* already closed */
      }
    },
    close() {
      if (closed || !controller) return
      try {
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      } catch {
        /* ignore */
      }
      closed = true
    },
    aborted: () => false,
  }
}

export function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

export function mockFetchReturning(handle: SseHandle) {
  return vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal
    if (signal) {
      signal.addEventListener('abort', () => {
        handle.close()
      })
    }
    return Promise.resolve(handle.response)
  })
}
