import { describe, expect, it } from 'vitest'
import { SELF, env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { createControlFrame, decodeControlFrame } from '../src/protocol/index.js'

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
function openSocket(): Promise<{ ws: WebSocket; next: () => Promise<any> }> {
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

describe('control channel over the Workers port', () => {
  let hostTokens: any, clientTokens: any, hostId = '', clientId = ''

  it('registers devices for the WebSocket test', async () => {
    const login: any = await (await call('/api/v1/auth/login', jsonPost({ email: ACCOUNT, password: PASSWORD }))).json()
    hostId = crypto.randomUUID(); clientId = crypto.randomUUID()
    hostTokens = await (await call('/api/v1/devices/register', jsonPost({
      v: 1, device: { deviceId: hostId, name: 'ws-host', role: 'host', platform: 'linux', identityKey: identityKey(), clientVersion: '0.6.4' },
    }, login.token))).json()
    clientTokens = await (await call('/api/v1/devices/register', jsonPost({
      v: 1, device: { deviceId: clientId, name: 'ws-client', role: 'client', platform: 'web', identityKey: identityKey(), clientVersion: '0.6.4' },
    }, login.token))).json()
    expect(hostTokens.accessToken).toBeTruthy()
  })

  it('rejects an upgrade on the wrong path', async () => {
    const res = await call('/ws/v1/wrong', { headers: { Upgrade: 'websocket' } })
    expect(res.status).toBe(403)
  })

  it('resumes negotiation and forwards a relay frame across two evictions', async () => {
    const host = await openSocket()
    const client = await openSocket()

    host.ws.send(JSON.stringify(createControlFrame('hello', {
      role: 'host', deviceId: hostId, accessToken: hostTokens.accessToken, protocols: [1],
      capabilities: ['transport.relay'], clientVersion: '0.6.4',
    })))
    const hostAck = await host.next()
    expect(hostAck.type).toBe('hello.ack')
    expect(hostAck.payload.maxRelayFrameBytes).toBe(1024 * 1024)

    client.ws.send(JSON.stringify(createControlFrame('hello', {
      role: 'client', deviceId: clientId, accessToken: clientTokens.accessToken, protocols: [1],
      capabilities: ['transport.relay'], clientVersion: '0.6.4',
    })))
    const clientAck = await client.next()
    expect(clientAck.type).toBe('hello.ack')

    client.ws.send(JSON.stringify(createControlFrame('connect.request', { hostDeviceId: hostId, preferredTransports: ['relay'] })))
    const incoming = await host.next()
    expect(incoming.type).toBe('connect.incoming')
    const connectionId = incoming.payload.connectionId
    const ns = (env as any).REMOTE
    const stub = ns.get(ns.idFromName('self-hosted-single-account'))
    await evictDurableObject(stub)

    host.ws.send(JSON.stringify(createControlFrame('connect.accepted', { connectionId })))
    const accepted = await client.next()
    expect(accepted.type).toBe('connect.accepted')

    // Noise handshake steps 1 and 2 flip the link to 'ready'.
    client.ws.send(JSON.stringify(createControlFrame('secure.handshake', { connectionId, targetDeviceId: hostId, step: 1, data: 'AAAA' })))
    expect((await host.next()).type).toBe('secure.handshake')
    host.ws.send(JSON.stringify(createControlFrame('secure.handshake', { connectionId, targetDeviceId: clientId, step: 2, data: 'BBBB' })))
    expect((await client.next()).type).toBe('secure.handshake')
    await evictDurableObject(stub)

    client.ws.send(JSON.stringify(createControlFrame('relay', { connectionId, targetDeviceId: hostId, counter: 0, ciphertext: 'CCCC' })))
    const relayed = await host.next()
    expect(relayed.type).toBe('relay')
    expect(relayed.payload.ciphertext).toBe('CCCC')

    // A counter that does not advance is a protocol violation.
    client.ws.send(JSON.stringify(createControlFrame('relay', { connectionId, targetDeviceId: hostId, counter: 0, ciphertext: 'DDDD' })))
    const error = await client.next()
    expect(error.type).toBe('error')

    host.ws.close(1000, 'done')
    client.ws.close(1000, 'done')
  }, 30_000)

  it('advertises transport.turn when the Cloudflare TURN provider is configured', async () => {
    const host = await openSocket()
    host.ws.send(JSON.stringify(createControlFrame('hello', {
      role: 'host', deviceId: hostId, accessToken: hostTokens.accessToken, protocols: [1],
      capabilities: ['transport.relay', 'transport.turn', 'transport.p2p'], clientVersion: '0.6.4',
    })))
    const ack = await host.next()
    expect(ack.type).toBe('hello.ack')
    expect(ack.payload.capabilities).toContain('transport.turn')
    host.ws.close(1000, 'done')
  }, 30_000)

  it('refuses TURN credentials for a connection this device is not part of', async () => {
    // Unknown connection id: the route authorizes before ever calling Cloudflare,
    // so a configured provider can never leak credentials to an unrelated device.
    const res = await call('/api/v1/turn/credentials?connection_id=does-not-exist', {
      headers: { authorization: 'Bearer ' + clientTokens.accessToken },
    })
    expect(res.status).toBe(404)
    expect((await res.json() as any).error.code).toBe('CONNECTION_NOT_FOUND')
  }, 30_000)

  it('drops a replaced link with its connectionId so eviction cannot resurrect it', async () => {
    const host = await openSocket()
    const client = await openSocket()
    try {
      host.ws.send(JSON.stringify(createControlFrame('hello', {
        role: 'host', deviceId: hostId, accessToken: hostTokens.accessToken, protocols: [1],
        capabilities: ['transport.relay'], clientVersion: '0.6.4',
      })))
      expect((await host.next()).type).toBe('hello.ack')
      client.ws.send(JSON.stringify(createControlFrame('hello', {
        role: 'client', deviceId: clientId, accessToken: clientTokens.accessToken, protocols: [1],
        capabilities: ['transport.relay'], clientVersion: '0.6.4',
      })))
      expect((await client.next()).type).toBe('hello.ack')

      const request = () => client.ws.send(JSON.stringify(createControlFrame('connect.request', {
        hostDeviceId: hostId, preferredTransports: ['relay'],
      })))
      request()
      const first = (await host.next()).payload.connectionId
      request()
      expect((await host.next()).type).toBe('error')
      expect((await host.next()).type).toBe('connect.incoming')

      const stub = (env as any).REMOTE.get((env as any).REMOTE.idFromName('self-hosted-single-account'))
      await evictDurableObject(stub)
      const state = await runInDurableObject(stub, async (instance: any, s: any) => {
        await instance.ready
        await instance.gateway.ensureLoaded()
        return {
          ids: [...instance.gateway.droppedLinks.keys()],
          stored: await s.storage.get('rt:routing'),
        }
      })
      expect(state.ids).toContain(first)
      expect(state.stored.dropped.some((entry: any) => entry.connectionId === first)).toBe(true)
    } finally {
      host.ws.close(1000, 'done')
      client.ws.close(1000, 'done')
    }
  }, 30_000)

  it('pings silent peers after eviction and schedules past the ping interval', async () => {
    const host = await openSocket()
    try {
      host.ws.send(JSON.stringify(createControlFrame('hello', {
        role: 'host', deviceId: hostId, accessToken: hostTokens.accessToken, protocols: [1],
        capabilities: ['transport.relay'], clientVersion: '0.6.4',
      })))
      expect((await host.next()).type).toBe('hello.ack')

      const stub = (env as any).REMOTE.get((env as any).REMOTE.idFromName('self-hosted-single-account'))
      // Age liveness only in the durable attachment, then evict: the alarm must
      // rebuild the peer from that attachment instead of an awake projection.
      await runInDurableObject(stub, async (_i: any, state: any) => {
        const ws = state.getWebSockets().find((s: any) => s.readyState === 1)
        const meta = ws.deserializeAttachment()
        meta.lastSeen = Date.now() - 120_000
        meta.lastPong = Date.now() - 120_000
        ws.serializeAttachment(meta)
      })
      await evictDurableObject(stub)
      expect(await runDurableObjectAlarm(stub)).toBe(true)

      const ping = await host.next()
      expect(ping.type).toBe('ping')
      const delay = await runInDurableObject(stub, async (_i: any, state: any) => {
        const at = await state.storage.getAlarm()
        return at === null ? null : at - Date.now()
      })
      expect(delay).not.toBeNull()
      expect(delay!).toBeGreaterThan(5_000)
      host.ws.send(JSON.stringify(createControlFrame('pong', { nonce: ping.payload.nonce })))
    } finally {
      host.ws.close(1000, 'done')
    }
  }, 60_000)

  it('keeps a healthy peer alive after pong survives eviction', async () => {
    const host = await openSocket()
    try {
      host.ws.send(JSON.stringify(createControlFrame('hello', {
        role: 'host', deviceId: hostId, accessToken: hostTokens.accessToken, protocols: [1],
        capabilities: ['transport.relay'], clientVersion: '0.6.4',
      })))
      expect((await host.next()).type).toBe('hello.ack')

      const stub = (env as any).REMOTE.get((env as any).REMOTE.idFromName('self-hosted-single-account'))
      await runInDurableObject(stub, async (_i: any, state: any) => {
        const ws = state.getWebSockets().find((s: any) => s.readyState === 1)
        const meta = ws.deserializeAttachment()
        meta.lastSeen = meta.lastPong = Date.now() - 400_000
        ws.serializeAttachment(meta)
      })
      await evictDurableObject(stub)
      const nonce = crypto.randomUUID()
      host.ws.send(JSON.stringify(createControlFrame('pong', { nonce })))
      host.ws.send(JSON.stringify(createControlFrame('ping', { nonce })))
      expect((await host.next()).type).toBe('pong')

      // Evict again: the alarm may only trust what the pong persisted.
      await evictDurableObject(stub)
      expect(await runDurableObjectAlarm(stub)).toBe(true)
      const alive = await runInDurableObject(stub, async (instance: any) => instance.gateway.peers.has(hostId))
      expect(alive).toBe(true)
    } finally {
      host.ws.close(1000, 'done')
    }
  }, 60_000)
})
