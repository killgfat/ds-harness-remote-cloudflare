import { describe, expect, it } from 'vitest'
import { createControlFrame } from '../src/protocol/index.js'
import { Gateway, WS_CLOSED, WS_OPEN, type GatewayHost, type GatewayOptions, type SocketLike } from '../src/gateway.js'
import { Store, type StoreState } from '../src/store.js'

const ACCOUNT = 'maid@example.com'

/**
 * Gateway transport policy.
 *
 * Covers the capability advertisement in `hello.ack` (WebRTC enabled/disabled,
 * TURN availability), the fallback budget reported to clients, the optional
 * `maxUploadBytes` field forwarded in `connect.incoming`, and the places that
 * gate connect attempts and relay frames on the negotiated transports.
 *
 * The gateway runs against a directly constructed Gateway instead of
 * `SELF.fetch`, because the deployment options are per-instance while the
 * vitest bindings are global. A fake socket/host pair gives the same code path
 * as the Durable Object, minus the binding.
 */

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
const NO_RELAY_CAPABILITIES = ['transport.lan', 'transport.p2p', 'transport.turn', 'attention.signal.v1']

async function ackOf(h: Harness, capabilities: string[] = ALL_CAPABILITIES): Promise<any> {
  const peer = await openPeer(h, 'host', capabilities)
  const [ack] = peer.socket.drain()
  expect(ack.type).toBe('hello.ack')
  return ack.payload
}

describe('capability advertisement', () => {
  it('advertises every transport when TURN is configured', async () => {
    const ack = await ackOf(harness({ turnEnabled: true }))
    expect(ack.capabilities).toEqual([...ALL_CAPABILITIES])
    expect(ack.webrtcEnabled).toBe(true)
    expect(ack.webrtcFallbackTimeoutMs).toBe(12_000)
  })

  it('advertises only transport.relay when WebRTC is disabled', async () => {
    const ack = await ackOf(harness({ webrtcEnabled: false, turnEnabled: true }))
    expect(ack.capabilities).toEqual(['transport.relay', 'attention.signal.v1'])
    expect(ack.webrtcEnabled).toBe(false)
    expect(ack.webrtcFallbackTimeoutMs).toBe(12_000)
  })

  it('uses the short direct-only fallback when no TURN provider is configured', async () => {
    const ack = await ackOf(harness({ turnEnabled: false }))
    expect(ack.webrtcEnabled).toBe(true)
    expect(ack.webrtcFallbackTimeoutMs).toBe(3_000)
  })

  it('reports webrtcEnabled false when the client offers no WebRTC transport', async () => {
    const ack = await ackOf(harness({ turnEnabled: true }), ['transport.relay', 'attention.signal.v1'])
    expect(ack.capabilities).toEqual(['transport.relay', 'attention.signal.v1'])
    expect(ack.webrtcEnabled).toBe(false)
  })
})

describe('connect.incoming maxUploadBytes', () => {
  async function incomingOf(h: Harness): Promise<any> {
    const host = await openPeer(h, 'host', ALL_CAPABILITIES)
    host.socket.drain()
    const client = await openPeer(h, 'client', ALL_CAPABILITIES)
    client.socket.drain()
    await h.gateway.onMessage(client.socket, JSON.stringify(createControlFrame('connect.request', {
      hostDeviceId: host.deviceId,
      preferredTransports: ['relay'],
    })))
    return host.socket.drain()[0]
  }

  it('is omitted when unset and forwarded when configured', async () => {
    const plain = await incomingOf(harness())
    expect(plain.type).toBe('connect.incoming')
    expect(plain.payload).not.toHaveProperty('maxUploadBytes')

    const limited = await incomingOf(harness({ maxUploadBytes: 100 * 1024 * 1024 }))
    expect(limited.type).toBe('connect.incoming')
    expect(limited.payload.maxUploadBytes).toBe(100 * 1024 * 1024)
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

describe('connect.request when WebRTC is disabled', () => {
  it('answers a WebRTC-only attempt list with a retryable error and keeps the socket', async () => {
    const h = harness({ webrtcEnabled: false })
    const host = await openPeer(h, 'host', ALL_CAPABILITIES)
    host.socket.drain()
    const client = await openPeer(h, 'client', ALL_CAPABILITIES)
    client.socket.drain()

    // Both peers only negotiated `transport.relay`; a WebRTC-only attempt list
    // cannot negotiate, and it must not cost the whole control socket.
    await h.gateway.onMessage(client.socket, JSON.stringify(createControlFrame('connect.request', {
      hostDeviceId: host.deviceId,
      preferredTransports: ['lan', 'p2p', 'turn'],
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

  it('still connects over Relay when both peers offer all transports', async () => {
    const h = harness({ webrtcEnabled: false })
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
    expect(incoming.payload.preferredTransports).toEqual(['relay'])
    expect(client.socket.drain()).toEqual([])
  })
})

describe('relay frames on a link that never negotiated relay', () => {
  it('rejects the frame instead of forwarding it', async () => {
    const h = harness({ turnEnabled: true })
    const host = await openPeer(h, 'host', NO_RELAY_CAPABILITIES)
    host.socket.drain()
    const client = await openPeer(h, 'client', NO_RELAY_CAPABILITIES)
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
    // The Host must never see the frame itself. It only learns that the link
    // was dropped, exactly like any other protocol violation on an established
    // connection.
    const hostFrames = host.socket.drain()
    expect(hostFrames.map(f => f.type)).toEqual(['error'])
    expect(hostFrames[0].payload.code).toBe('INVALID_MESSAGE')
    expect(hostFrames[0].payload.connectionId).toBe(connectionId)
  })
})
