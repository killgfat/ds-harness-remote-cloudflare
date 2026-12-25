import { describe, expect, it } from 'vitest'
import { SELF, env } from 'cloudflare:test'
import { createControlFrame } from '../src/protocol/index.js'
import { Gateway, WS_CLOSED, WS_OPEN, type GatewayHost, type GatewayOptions, type SocketLike } from '../src/gateway.js'
import { Store, type StoreState } from '../src/store.js'
import {
  TRANSPORT_ENV_NAME,
  TRANSPORT_NAMES,
  TransportConfigError,
  filterTransportCapabilities,
  parseTransportAllowlist,
  validateTransportAllowlist,
} from '../src/transports.js'

const ACCOUNT = 'maid@example.com'
const PASSWORD = 'correct-horse-battery'

/**
 * Transport allowlist (`DSH_SERVER_TRANSPORTS`).
 *
 * Two layers are covered: the pure policy functions, and the gateway behaviour
 * they drive — the capability advertisement in `hello.ack` plus the two places
 * where the historical "relay is the floor" assumption used to live.
 *
 * The gateway layer runs against a directly constructed Gateway instead of
 * `SELF.fetch`, because the allowlist is a per-deployment option while the
 * vitest bindings are global. A fake socket/host pair gives the same code path
 * as the Durable Object, minus the binding.
 */

describe('parseTransportAllowlist', () => {
  it('treats unset or empty values as unrestricted', () => {
    expect(parseTransportAllowlist(undefined)).toBeUndefined()
    expect(parseTransportAllowlist('')).toBeUndefined()
    expect(parseTransportAllowlist('   ')).toBeUndefined()
    expect(parseTransportAllowlist(' , ,')).toBeUndefined()
  })

  it('accepts a single transport', () => {
    expect(parseTransportAllowlist('turn')).toEqual(['turn'])
    expect(parseTransportAllowlist(' relay ')).toEqual(['relay'])
  })

  it('parses a list without relay', () => {
    const parsed = parseTransportAllowlist('lan,p2p,turn')
    expect(parsed).toEqual(['lan', 'p2p', 'turn'])
    expect(parsed).not.toContain('relay')
  })

  it('canonicalizes order, trims entries and drops duplicates', () => {
    expect(parseTransportAllowlist('relay, lan')).toEqual(['lan', 'relay'])
    expect(parseTransportAllowlist('lan,lan,p2p')).toEqual(['lan', 'p2p'])
  })

  it('rejects an unknown name instead of silently ignoring it', () => {
    expect(() => parseTransportAllowlist('lan,relay,nope')).toThrow(TransportConfigError)
    expect(() => parseTransportAllowlist('lan,relay,nope')).toThrow(TRANSPORT_ENV_NAME)
    expect(() => parseTransportAllowlist('transport.turn')).toThrow(TransportConfigError)
    // A typo must never be able to narrow the policy into something valid.
    expect(() => parseTransportAllowlist('lan,turn,')).not.toThrow()
  })
})

describe('filterTransportCapabilities', () => {
  const all = [...TRANSPORT_NAMES.map(name => `transport.${name}`), 'attention.signal.v1']

  it('returns everything when there is no allowlist', () => {
    expect(filterTransportCapabilities(all, undefined)).toEqual(all)
  })

  it('keeps only the allowed transports and always keeps other capabilities', () => {
    expect(filterTransportCapabilities(all, ['turn'])).toEqual(['transport.turn', 'attention.signal.v1'])
    expect(filterTransportCapabilities(all, ['lan', 'p2p', 'turn'])).toEqual([
      'transport.lan', 'transport.p2p', 'transport.turn', 'attention.signal.v1',
    ])
  })

  it('drops an unknown transport capability once an allowlist exists', () => {
    expect(filterTransportCapabilities(['transport.quic', 'transport.relay'], ['relay'])).toEqual(['transport.relay'])
  })
})

describe('validateTransportAllowlist', () => {
  it('is silent without an allowlist or when TURN is configured', () => {
    expect(validateTransportAllowlist(undefined, { turnEnabled: false })).toEqual([])
    expect(validateTransportAllowlist(['turn'], { turnEnabled: true })).toEqual([])
    expect(validateTransportAllowlist(['lan', 'relay'], { turnEnabled: false })).toEqual([])
  })

  it('reports turn without a TURN provider', () => {
    const problems = validateTransportAllowlist(['lan', 'turn'], { turnEnabled: false })
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('Cloudflare')
    expect(problems[0]).toContain('DSH_SERVER_CLOUDFLARE_TURN_KEY_ID')
  })
})

// ---------------------------------------------------------------------------
// Gateway layer
// ---------------------------------------------------------------------------

class FakeSocket implements SocketLike {
  readyState = WS_OPEN
  bufferedAmount = 0
  private readonly outbox: string[] = []
  private attachment: unknown = undefined
  send(data: string): void { this.outbox.push(data) }
  close(): void { this.readyState = WS_CLOSED }
  serializeAttachment(value: unknown): void { this.attachment = structuredClone(value) }
  deserializeAttachment(): unknown { return this.attachment }
  /** Everything sent since the previous call, decoded. */
  drain(): any[] { return this.outbox.splice(0).map(raw => JSON.parse(raw)) }
}

function identityKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

interface Harness {
  routingWrites: unknown[]
  gateway: Gateway
  store: Store
}

function harness(options: GatewayOptions = {}): Harness {
  const state: StoreState = { version: 1, account: ACCOUNT, salt: 'salt', verifier: 'verifier', devices: {}, tokens: {} }
  const store = new Store(state, ACCOUNT, async () => {})
  const sockets: SocketLike[] = []
  const values = new Map<string, unknown>()
  const routingWrites: unknown[] = []
  const host: GatewayHost = {
    acceptWebSocket: ws => { sockets.push(ws) },
    getWebSockets: () => sockets,
    storage: {
      get: key => Promise.resolve(values.get(key) as never),
      put: async (key, value) => {
        values.set(key, value)
        if (key === 'rt:routing') routingWrites.push(value)
      },
      setAlarm: async () => {},
      getAlarm: async () => null,
    },
  }
  // 'silent' keeps the test output free of lifecycle logs.
  const gateway = new Gateway(store, 'https://remote.test', host, { logLevel: 'silent', ...options })
  return { gateway, store, routingWrites }
}

interface Peer {
  socket: FakeSocket
  deviceId: string
}

async function openPeer(h: Harness, role: 'host' | 'client', capabilities: string[]): Promise<Peer> {
  const descriptor = {
    deviceId: crypto.randomUUID(),
    name: role + '-under-test',
    role,
    platform: role === 'host' ? 'linux' : 'web',
    identityKey: identityKey(),
    clientVersion: '0.6.4',
  }
  const tokens = h.store.register(descriptor as never)
  const socket = new FakeSocket()
  h.gateway.acceptSocket(socket)
  await h.gateway.onMessage(socket, JSON.stringify(createControlFrame('hello', {
    role,
    deviceId: descriptor.deviceId,
    accessToken: tokens.accessToken,
    protocols: [1],
    capabilities,
    clientVersion: '0.6.4',
  })))
  return { socket, deviceId: descriptor.deviceId }
}

/** Everything a modern peer offers; `hello.ack` echoes only the intersection. */
const ALL_CAPABILITIES = ['transport.lan', 'transport.p2p', 'transport.turn', 'transport.relay', 'attention.signal.v1']

async function ackOf(h: Harness): Promise<string[]> {
  const peer = await openPeer(h, 'host', ALL_CAPABILITIES)
  const [ack] = peer.socket.drain()
  expect(ack.type).toBe('hello.ack')
  return ack.payload.capabilities as string[]
}

describe('capability advertisement', () => {
  it('advertises every transport when no allowlist is configured', async () => {
    const capabilities = await ackOf(harness({ turnEnabled: true }))
    expect(capabilities).toEqual([...ALL_CAPABILITIES])
  })

  it('advertises only transport.turn for DSH_SERVER_TRANSPORTS=turn', async () => {
    const capabilities = await ackOf(harness({ turnEnabled: true, transports: ['turn'] }))
    expect(capabilities).toEqual(['transport.turn', 'attention.signal.v1'])
  })

  it('keeps direct transports but drops transport.relay when only relay is disabled', async () => {
    const capabilities = await ackOf(harness({ turnEnabled: true, transports: ['lan', 'p2p', 'turn'] }))
    expect(capabilities).toEqual(['transport.lan', 'transport.p2p', 'transport.turn', 'attention.signal.v1'])
    expect(capabilities).not.toContain('transport.relay')
  })
})

describe('gateway routing persistence', () => {
  it('closes all links to a host with one routing write', async () => {
    const h = harness()
    const host = await openPeer(h, 'host', ALL_CAPABILITIES)
    host.socket.drain()
    const clients = []
    for (let i = 0; i < 3; i++) {
      const client = await openPeer(h, 'client', ALL_CAPABILITIES)
      client.socket.drain()
      await h.gateway.onMessage(client.socket, JSON.stringify(createControlFrame('connect.request', {
        hostDeviceId: host.deviceId, preferredTransports: ['relay'],
      })))
      const [incoming] = host.socket.drain()
      expect(incoming.type).toBe('connect.incoming')
      clients.push({ socket: client.socket, connectionId: incoming.payload.connectionId })
    }

    const writes = h.routingWrites.length
    await h.gateway.disconnect(host.deviceId, 'CONNECTION_FAILED')
    expect(h.routingWrites).toHaveLength(writes + 1)
    expect(h.routingWrites.at(-1)).toMatchObject({
      links: [], dropped: clients.map(({ connectionId }) => ({ connectionId })),
    })
    for (const { socket, connectionId } of clients) {
      expect(socket.drain()).toMatchObject([{ type: 'error', payload: { connectionId, code: 'CONNECTION_FAILED' } }])
      expect(socket.readyState).toBe(WS_OPEN)
    }
  })
})

describe('connect.request without relay', () => {
  it('answers a relay-only attempt with a retryable error and keeps the socket', async () => {
    const h = harness({ turnEnabled: true, transports: ['turn'] })
    const host = await openPeer(h, 'host', ALL_CAPABILITIES)
    host.socket.drain()
    const client = await openPeer(h, 'client', ALL_CAPABILITIES)
    client.socket.drain()

    // The last attempt a Client makes is relay-only; on this deployment it can
    // never negotiate, and it must not cost the whole control socket.
    await h.gateway.onMessage(client.socket, JSON.stringify(createControlFrame('connect.request', {
      hostDeviceId: host.deviceId,
      preferredTransports: ['relay'],
    })))

    const frames = client.socket.drain()
    expect(frames).toHaveLength(1)
    expect(frames[0].type).toBe('error')
    expect(frames[0].payload.code).toBe('CAPABILITY_NOT_SUPPORTED')
    expect(frames[0].payload.retryable).toBe(true)
    // No close frame, no teardown: the peer is still registered.
    expect(client.socket.readyState).toBe(WS_OPEN)
    expect(h.gateway.peers.has(client.deviceId)).toBe(true)
    // The Host was never disturbed by the failed attempt.
    expect(host.socket.drain()).toEqual([])
  })

  it('still connects over a direct transport that both peers advertised', async () => {
    const h = harness({ turnEnabled: true, transports: ['lan', 'p2p', 'turn'] })
    const host = await openPeer(h, 'host', ALL_CAPABILITIES)
    host.socket.drain()
    const client = await openPeer(h, 'client', ALL_CAPABILITIES)
    client.socket.drain()

    await h.gateway.onMessage(client.socket, JSON.stringify(createControlFrame('connect.request', {
      hostDeviceId: host.deviceId,
      preferredTransports: ['lan', 'relay'],
    })))

    const [incoming] = host.socket.drain()
    expect(incoming.type).toBe('connect.incoming')
    expect(incoming.payload.preferredTransports).toEqual(['lan'])
    expect(client.socket.drain()).toEqual([])
  })
})

describe('relay frames on a link that never negotiated relay', () => {
  it('rejects the frame instead of forwarding it', async () => {
    const h = harness({ turnEnabled: true, transports: ['lan', 'p2p', 'turn'] })
    const host = await openPeer(h, 'host', ALL_CAPABILITIES)
    host.socket.drain()
    const client = await openPeer(h, 'client', ALL_CAPABILITIES)
    client.socket.drain()

    await h.gateway.onMessage(client.socket, JSON.stringify(createControlFrame('connect.request', {
      hostDeviceId: host.deviceId,
      preferredTransports: ['lan'],
    })))
    const [incoming] = host.socket.drain()
    const connectionId = incoming.payload.connectionId

    await h.gateway.onMessage(host.socket, JSON.stringify(createControlFrame('connect.accepted', { connectionId })))
    expect(client.socket.drain().map(f => f.type)).toEqual(['connect.accepted'])

    // Noise handshake steps 1 and 2 flip the link to 'ready' over `lan` only.
    await h.gateway.onMessage(client.socket, JSON.stringify(createControlFrame('secure.handshake', {
      connectionId, targetDeviceId: host.deviceId, step: 1, data: 'AAAA',
    })))
    expect(host.socket.drain().map(f => f.type)).toEqual(['secure.handshake'])
    await h.gateway.onMessage(host.socket, JSON.stringify(createControlFrame('secure.handshake', {
      connectionId, targetDeviceId: client.deviceId, step: 2, data: 'BBBB',
    })))
    expect(client.socket.drain().map(f => f.type)).toEqual(['secure.handshake'])

    await h.gateway.onMessage(client.socket, JSON.stringify(createControlFrame('relay', {
      connectionId, targetDeviceId: host.deviceId, counter: 0, ciphertext: 'CCCC',
    })))

    const errors = client.socket.drain()
    expect(errors.map(f => f.type)).toEqual(['error'])
    expect(errors[0].payload.code).toBe('INVALID_MESSAGE')
    expect(errors[0].payload.connectionId).toBe(connectionId)
    // The Host must never see the frame itself: the Worker data plane is off.
    // It only learns that the link was dropped, exactly like any other protocol
    // violation on an established connection.
    const hostFrames = host.socket.drain()
    expect(hostFrames.map(f => f.type)).toEqual(['error'])
    expect(hostFrames[0].payload.code).toBe('INVALID_MESSAGE')
    expect(hostFrames[0].payload.connectionId).toBe(connectionId)
  })
})

// ---------------------------------------------------------------------------
// End to end through the real Worker + Durable Object.
//
// The binding is not in vitest.config.ts (it must stay global for every other
// spec), and `env` is read exactly once, when the Durable Object boots. A value
// written before the first SELF call therefore applies to that boot, and the
// failure cases use their own Durable Object id so each gets a fresh boot.
// ---------------------------------------------------------------------------

const call = (path: string, init?: RequestInit) => SELF.fetch('https://remote.test' + path, init)
const jsonPost = (body: unknown, token?: string) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
  body: JSON.stringify(body),
})

/** A Durable Object with its own id, i.e. its own boot and its own storage. */
const freshStub = (name: string) => {
  const namespace = (env as any).REMOTE
  return namespace.get(namespace.idFromName(name)) as any
}

describe('DSH_SERVER_TRANSPORTS=turn over the real Worker', () => {
  it('advertises only transport.turn in hello.ack', async () => {
    ;(env as any).DSH_SERVER_TRANSPORTS = 'turn'
    const login: any = await (await call('/api/v1/auth/login', jsonPost({ email: ACCOUNT, password: PASSWORD }))).json()
    expect(login.token).toBeTruthy()
    const deviceId = crypto.randomUUID()
    const tokens: any = await (await call('/api/v1/devices/register', jsonPost({
      v: 1,
      device: { deviceId, name: 'policy-host', role: 'host', platform: 'linux', identityKey: identityKey(), clientVersion: '0.6.4' },
    }, login.token))).json()
    expect(tokens.accessToken).toBeTruthy()

    const opened = await (SELF.fetch('https://remote.test/ws/v1/connect', { headers: { Upgrade: 'websocket' } }) as unknown as Promise<Response>)
    const ws = opened.webSocket!
    ws.accept()
    const queue: any[] = []
    const waiters: Array<(value: any) => void> = []
    ws.addEventListener('message', (event: MessageEvent) => {
      const value = JSON.parse(String(event.data))
      const waiter = waiters.shift()
      if (waiter) waiter(value)
      else queue.push(value)
    })
    const next = () => queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise<any>(resolve => waiters.push(resolve))

    // A modern peer offers all four transports; only TURN comes back.
    ws.send(JSON.stringify(createControlFrame('hello', {
      role: 'host',
      deviceId,
      accessToken: tokens.accessToken,
      protocols: [1],
      capabilities: ALL_CAPABILITIES,
      clientVersion: '0.6.4',
    })))
    const ack = await next()
    expect(ack.type).toBe('hello.ack')
    expect(ack.payload.capabilities).toEqual(['transport.turn', 'attention.signal.v1'])
    expect(ack.payload.capabilities).not.toContain('transport.relay')
    ws.close(1000, 'done')
  }, 30_000)
})

describe('boot refuses an unusable policy', () => {
  it('reports SERVER_MISCONFIGURED for an unknown transport name', async () => {
    ;(env as any).DSH_SERVER_TRANSPORTS = 'lan,nope'
    const res = await freshStub('transport-policy-unknown').fetch(
      new Request('https://remote.test/api/v1/me', { headers: { authorization: 'Bearer none' } }),
    )
    expect(res.status).toBe(503)
    const body: any = await res.json()
    expect(body.error.code).toBe('SERVER_MISCONFIGURED')
    expect(body.error.message).toContain(TRANSPORT_ENV_NAME)
  }, 30_000)

  it('reports SERVER_MISCONFIGURED for turn without a TURN provider', async () => {
    ;(env as any).DSH_SERVER_TRANSPORTS = 'turn'
    delete (env as any).DSH_SERVER_CLOUDFLARE_TURN_KEY_ID
    delete (env as any).DSH_SERVER_CLOUDFLARE_TURN_API_TOKEN
    const res = await freshStub('transport-policy-no-turn').fetch(
      new Request('https://remote.test/api/v1/me', { headers: { authorization: 'Bearer none' } }),
    )
    expect(res.status).toBe(503)
    const body: any = await res.json()
    expect(body.error.code).toBe('SERVER_MISCONFIGURED')
    expect(body.error.message).toContain('DSH_SERVER_CLOUDFLARE_TURN_KEY_ID')
  }, 30_000)
})
