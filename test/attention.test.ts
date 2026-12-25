import { describe, expect, it } from 'vitest'
import { SELF, env, runInDurableObject } from 'cloudflare:test'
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
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const digest = (revision: number) => ({
  revision, pendingApprovals: 1, pendingQuestions: 0, runningSessions: 0, completedUnread: 0,
  urgentKind: null, urgency: 'normal', updatedAt: Date.now(),
})
const stubOf = () => { const ns = (env as any).REMOTE; return ns.get(ns.idFromName('self-hosted-single-account')) }

describe('attention signal over the Workers port', () => {
  let hostTokens: any, clientTokens: any, hostId = '', clientId = ''

  it('registers devices for the attention test', async () => {
    const login: any = await (await call('/api/v1/auth/login', jsonPost({ email: ACCOUNT, password: PASSWORD }))).json()
    hostId = crypto.randomUUID(); clientId = crypto.randomUUID()
    hostTokens = await (await call('/api/v1/devices/register', jsonPost({
      v: 1, device: { deviceId: hostId, name: 'attn-host', role: 'host', platform: 'linux', identityKey: identityKey(), clientVersion: '0.6.4' },
    }, login.token))).json()
    clientTokens = await (await call('/api/v1/devices/register', jsonPost({
      v: 1, device: { deviceId: clientId, name: 'attn-client', role: 'client', platform: 'web', identityKey: identityKey(), clientVersion: '0.6.4' },
    }, login.token))).json()
    expect(hostTokens.accessToken).toBeTruthy()
  })

  it('advertises attention.signal.v1 and exposes attentionDigest via presence', async () => {
    const host = await openSocket()
    const client = await openSocket()

    host.ws.send(JSON.stringify(createControlFrame('hello', {
      role: 'host', deviceId: hostId, accessToken: hostTokens.accessToken, protocols: [1],
      capabilities: ['transport.relay', 'attention.signal.v1'], clientVersion: '0.6.4',
    })))
    const hostAck = await host.next()
    expect(hostAck.type).toBe('hello.ack')
    expect(hostAck.payload.capabilities).toContain('attention.signal.v1')

    client.ws.send(JSON.stringify(createControlFrame('hello', {
      role: 'client', deviceId: clientId, accessToken: clientTokens.accessToken, protocols: [1],
      capabilities: ['transport.relay'], clientVersion: '0.6.4',
    })))
    expect((await client.next()).type).toBe('hello.ack')

    const presence = () => call(`/api/v1/devices/${hostId}/presence`, { headers: { authorization: 'Bearer ' + clientTokens.accessToken } })
    host.ws.send(JSON.stringify(createControlFrame('host.attention.signal', { digest: digest(5) })))
    await sleep(50)
    expect((await (await presence()).json() as any).attentionDigest.revision).toBe(5)

    // Revisions are monotonic: an old revision is ignored, a newer one wins.
    host.ws.send(JSON.stringify(createControlFrame('host.attention.signal', { digest: digest(3) })))
    await sleep(30)
    expect((await (await presence()).json() as any).attentionDigest.revision).toBe(5)
    host.ws.send(JSON.stringify(createControlFrame('host.attention.signal', { digest: digest(6) })))
    await sleep(30)
    expect((await (await presence()).json() as any).attentionDigest.revision).toBe(6)

    // Simulate a Durable Object eviction: only the socket attachment survives.
    await runInDurableObject(stubOf(), async (instance: any) => {
      instance.gateway.peers.clear()
      instance.gateway.attentionStates.clear()
      instance.gateway.loaded = false
    })
    expect((await (await presence()).json() as any).attentionDigest.revision).toBe(6)
    host.ws.send(JSON.stringify(createControlFrame('host.attention.signal', { digest: digest(4) })))
    await sleep(30)
    expect((await (await presence()).json() as any).attentionDigest.revision).toBe(6)
    host.ws.send(JSON.stringify(createControlFrame('host.attention.signal', { digest: digest(7) })))
    await sleep(30)
    expect((await (await presence()).json() as any).attentionDigest.revision).toBe(7)

    host.ws.close(1000, 'done')
    await sleep(80)
    expect((await (await presence()).json() as any).attentionDigest).toBeUndefined()
    client.ws.close(1000, 'done')
  }, 30_000)
})
