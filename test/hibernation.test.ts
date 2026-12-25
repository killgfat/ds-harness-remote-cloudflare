import { describe, expect, it } from 'vitest'
import { SELF, env, evictDurableObject, runInDurableObject, runDurableObjectAlarm } from 'cloudflare:test'
import worker, { type Env } from '../src/index.js'
import { createControlFrame } from '../src/protocol/index.js'

const ACCOUNT = 'maid@example.com'
const PASSWORD = 'correct-horse-battery'

function call(path: string, init?: RequestInit) { return SELF.fetch('https://remote.test' + path, init) }
const jsonPost = (body: unknown, token?: string) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
  body: JSON.stringify(body),
})
function identityKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
function openSocket() {
  const res = SELF.fetch('https://remote.test/ws/v1/connect', { headers: { Upgrade: 'websocket' } }) as unknown as Promise<Response>
  return res.then(response => {
    const ws = response.webSocket!
    ws.accept()
    const queue: any[] = []
    const waiters: Array<(v: any) => void> = []
    ws.addEventListener('message', (event: MessageEvent) => {
      const value = JSON.parse(String(event.data))
      const waiter = waiters.shift()
      if (waiter) waiter(value)
      else queue.push(value)
    })
    return {
      ws,
      next: () => queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(resolve => waiters.push(resolve)),
    }
  })
}

const stubOf = () => {
  const ns = (env as any).REMOTE
  return ns.get(ns.idFromName('self-hosted-single-account'))
}

describe('edge-layer short circuits', () => {
  it('answers health without touching the Durable Object', async () => {
    // Calling runInDurableObject here would itself start the object, racing
    // its first storage write. Fail directly on any attempt to access the DO.
    const bindings = {
      get REMOTE(): never { throw new Error('unexpected Durable Object lookup') },
      DSH_SERVER_ACCOUNT: ACCOUNT,
      DSH_SERVER_PASSWORD: PASSWORD,
    } satisfies Env
    for (const path of ['/health', '/healthz', '/ready']) {
      const res = await worker.fetch(new Request('https://remote.test' + path), bindings)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ status: 'ok' })
    }
  })

  it('rejects an unauthenticated API call without waking the object', async () => {
    const res = await call('/api/v1/devices', { headers: {} })
    expect(res.status).toBe(401)
    expect((await res.json() as any).error.code).toBe('AUTH_REQUIRED')
  })

  it('rejects a WebSocket upgrade on the wrong path at the edge', async () => {
    const res = await call('/ws/v1/nope', { headers: { Upgrade: 'websocket' } })
    expect(res.status).toBe(403)
  })

  it('lets the public auth endpoints through to the object', async () => {
    const res = await call('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'x@example.com', password: 'wrong-password' }),
    })
    // Not a 401 from the edge shim: the object produced the real answer.
    expect(res.status).toBe(401)
    const body: any = await res.json()
    expect(body.error.code).toBe('AUTH_INVALID')
  })
})

describe('hibernation and cost behaviour', () => {
  let hostTokens: any, hostId = ''

  it('registers a host device', async () => {
    const login: any = await (await call('/api/v1/auth/login', jsonPost({ email: ACCOUNT, password: PASSWORD }))).json()
    hostId = crypto.randomUUID()
    hostTokens = await (await call('/api/v1/devices/register', jsonPost({
      v: 1, device: { deviceId: hostId, name: 'hib-host', role: 'host', platform: 'linux', identityKey: identityKey(), clientVersion: '0.6.4' },
    }, login.token))).json()
    expect(hostTokens.accessToken).toBeTruthy()
  })

  it('accepts sockets through the Hibernation API (not server.accept)', async () => {
    const stub = stubOf()
    const sock = await openSocket()
    sock.ws.send(JSON.stringify(createControlFrame('hello', {
      role: 'host', deviceId: hostId, accessToken: hostTokens.accessToken, protocols: [1],
      capabilities: ['transport.relay'], clientVersion: '0.6.4',
    })))
    expect((await sock.next()).type).toBe('hello.ack')

    // ctx.getWebSockets() only returns hibernatable sockets; a socket accepted
    // with the plain WebSocket API would be invisible here.
    const count = await runInDurableObject(stub, async (_i: any, state: any) => state.getWebSockets().length)
    expect(count).toBeGreaterThanOrEqual(1)

    // And the peer identity must live in the serialized attachment, because the
    // object is allowed to be evicted at any moment.
    const meta = await runInDurableObject(stub, async (_i: any, state: any) => {
      const ws = state.getWebSockets()[0]
      return ws.deserializeAttachment()
    })
    expect(meta.peerId).toBe(hostId)
    expect(meta.role).toBe('host')
    sock.ws.close(1000, 'done')
  }, 30_000)

  it('stops scheduling alarms when idle and restores them for a new connection', async () => {
    // The disconnect may arm one short flush; once flushed, an empty room has
    // no pending work and must stop waking. A new connection restores the alarm
    // and keeps the timeout sweep running while a socket stays attached.
    await new Promise(resolve => setTimeout(resolve, 200))
    const stub = stubOf()
    await runDurableObjectAlarm(stub)
    expect(await runInDurableObject(stub, async (_i: any, state: any) => state.storage.getAlarm())).toBeNull()

    const sock = await openSocket()
    try {
      sock.ws.send(JSON.stringify(createControlFrame('hello', {
        role: 'host', deviceId: hostId, accessToken: hostTokens.accessToken, protocols: [1],
        capabilities: ['transport.relay'], clientVersion: '0.6.4',
      })))
      expect((await sock.next()).type).toBe('hello.ack')
      expect(await runInDurableObject(stub, async (_i: any, state: any) => state.storage.getAlarm())).not.toBeNull()
      expect(await runDurableObjectAlarm(stub)).toBe(true)
      const next = await runInDurableObject(stub, async (_i: any, state: any) => {
        const at = await state.storage.getAlarm()
        return at === null ? null : at - Date.now()
      })
      expect(next).not.toBeNull()
      expect(next!).toBeGreaterThan(0)
    } finally {
      sock.ws.close(1000, 'done')
    }
  }, 30_000)

  it('survives eviction: peers are rebuilt from socket attachments', async () => {
    const sock = await openSocket()
    sock.ws.send(JSON.stringify(createControlFrame('hello', {
      role: 'host', deviceId: hostId, accessToken: hostTokens.accessToken, protocols: [1],
      capabilities: ['transport.relay'], clientVersion: '0.6.4',
    })))
    expect((await sock.next()).type).toBe('hello.ack')

    const stub = stubOf()
    await evictDurableObject(stub)
    sock.ws.send(JSON.stringify(createControlFrame('connect.request', { hostDeviceId: hostId, preferredTransports: ['relay'] })))
    // A client-role frame from a host is rejected, but the point is that it was
    // attributed to the right peer instead of failing AUTH_INVALID.
    const reply = await sock.next()
    expect(reply.type).toBe('error')
    expect(reply.payload.code).toBe('MEMBERSHIP_REQUIRED')
    sock.ws.close(1000, 'done')
  }, 30_000)

  it('loads valid close records beside legacy entries without a connection id', async () => {
    const stub = stubOf()
    await runInDurableObject(stub, async (_instance: any, state: any) => {
      const legacy = { host: hostId, client: 'client', expiresAt: Date.now() + 60_000, droppedFrames: 0 }
      await state.storage.put('rt:routing', {
        links: [], dropped: [legacy, { ...legacy, connectionId: 'known', droppedFrames: 3 }],
      })
    })
    await evictDurableObject(stub)
    const dropped = await runInDurableObject(stub, async (instance: any) => {
      await instance.ready
      await instance.gateway.ensureLoaded()
      return [...instance.gateway.droppedLinks.keys()]
    })
    expect(dropped).toEqual(['known'])
  }, 20_000)

  it('closes an overdue handshake and stops the alarm when the last socket times out', async () => {
    const stub = stubOf()
    const sock = await openSocket()
    try {
      const closed = new Promise<CloseEvent>(resolve => sock.ws.addEventListener('close', resolve, { once: true }))
      await runInDurableObject(stub, async (_instance: any, state: any) => {
        const ws = state.getWebSockets().find((s: WebSocket) => s.deserializeAttachment().peerId === '')
        ws.serializeAttachment({ ...ws.deserializeAttachment(), connectedAt: Date.now() - 90_000 })
      })
      expect(await runDurableObjectAlarm(stub)).toBe(true)
      expect((await closed).reason).toBe('HELLO_TIMEOUT')
      expect(await runInDurableObject(stub, async (_i: any, state: any) => state.storage.getAlarm())).toBeNull()
    } finally {
      sock.ws.close(1000, 'done')
    }
  }, 30_000)
})
