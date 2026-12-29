import { describe, expect, it } from 'vitest'
import { env } from 'cloudflare:test'
import { createControlFrame } from '../src/protocol/index.js'

const ACCOUNT = 'maid@example.com'
const PASSWORD = 'correct-horse-battery'
const ALL_CAPABILITIES = ['transport.lan', 'transport.p2p', 'transport.turn', 'transport.relay', 'attention.signal.v1']

function identityKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function freshStub(name: string): any {
  const namespace = (env as any).REMOTE
  return namespace.get(namespace.idFromName(name))
}

async function withEnv<T>(patch: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const bindings = env as any
  const saved: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(patch)) {
    saved[key] = bindings[key]
    if (value === undefined) delete bindings[key]
    else bindings[key] = value
  }
  try {
    return await fn()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete bindings[key]
      else bindings[key] = value
    }
  }
}

const jsonPost = (body: unknown, token?: string) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
  body: JSON.stringify(body),
})

async function login(stub: any): Promise<string> {
  const res = await stub.fetch('https://remote.test/api/v1/auth/login', jsonPost({ email: ACCOUNT, password: PASSWORD }))
  expect(res.status).toBe(200)
  return (await res.json()).token
}

async function register(stub: any, token: string, role: 'host' | 'client'): Promise<{ deviceId: string; accessToken: string }> {
  const deviceId = crypto.randomUUID()
  const res = await stub.fetch('https://remote.test/api/v1/devices/register', jsonPost({
    v: 1,
    device: { deviceId, name: role + '-under-test', role, platform: role === 'host' ? 'linux' : 'web', identityKey: identityKey(), clientVersion: '0.6.4' },
  }, token))
  expect(res.status).toBe(200)
  return { deviceId, accessToken: (await res.json()).accessToken }
}

async function openSocket(stub: any): Promise<{ ws: WebSocket; next: () => Promise<any> }> {
  const response = await stub.fetch('https://remote.test/ws/v1/connect', { headers: { Upgrade: 'websocket' } })
  expect(response.status).toBe(101)
  const ws = response.webSocket!
  ws.accept()
  const queue: any[] = []
  const waiters: Array<(value: any) => void> = []
  ws.addEventListener('message', (event: MessageEvent) => {
    const value = JSON.parse(String(event.data))
    const waiter = waiters.shift()
    if (waiter) waiter(value)
    else queue.push(value)
  })
  return {
    ws,
    next: () => queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise<any>(resolve => waiters.push(resolve)),
  }
}

async function hello(stub: any, token: string, role: 'host' | 'client'): Promise<{ ws: WebSocket; next: () => Promise<any>; deviceId: string; ack: any }> {
  const device = await register(stub, token, role)
  const socket = await openSocket(stub)
  socket.ws.send(JSON.stringify(createControlFrame('hello', {
    role,
    deviceId: device.deviceId,
    accessToken: device.accessToken,
    protocols: [1],
    capabilities: ALL_CAPABILITIES,
    clientVersion: '0.6.4',
  })))
  const ack = await socket.next()
  expect(ack.type).toBe('hello.ack')
  return { ...socket, deviceId: device.deviceId, ack }
}

describe('DSH_SERVER_WEBRTC_ENABLED=0 over the real Worker', () => {
  it('advertises Relay only, reports webrtcEnabled false and sets transport relay', async () => {
    await withEnv({ DSH_SERVER_WEBRTC_ENABLED: '0' }, async () => {
      const stub = freshStub('webrtc-disabled')
      const token = await login(stub)
      const host = await hello(stub, token, 'host')
      expect(host.ack.payload.capabilities).toEqual(['transport.relay', 'attention.signal.v1'])
      expect(host.ack.payload.webrtcEnabled).toBe(false)
      expect(host.ack.payload.webrtcFallbackTimeoutMs).toBe(12_000)

      const devicesRes = await stub.fetch('https://remote.test/api/v1/account/devices', {
        headers: { authorization: 'Bearer ' + token },
      })
      expect(devicesRes.status).toBe(200)
      expect((await devicesRes.json()).transport).toBe('relay')
      host.ws.close(1000, 'done')
    })
  }, 30_000)

  it('still connects over Relay when both peers offer all transports', async () => {
    await withEnv({ DSH_SERVER_WEBRTC_ENABLED: '0' }, async () => {
      const stub = freshStub('webrtc-disabled-relay')
      const token = await login(stub)
      const host = await hello(stub, token, 'host')
      const client = await hello(stub, token, 'client')
      client.ws.send(JSON.stringify(createControlFrame('connect.request', {
        hostDeviceId: host.deviceId,
        preferredTransports: ['relay'],
      })))
      const incoming = await host.next()
      expect(incoming.type).toBe('connect.incoming')
      expect(incoming.payload.preferredTransports).toEqual(['relay'])
      expect(incoming.payload).not.toHaveProperty('maxUploadBytes')
      host.ws.close(1000, 'done')
      client.ws.close(1000, 'done')
    })
  }, 30_000)

})

describe('DSH_SERVER_MAX_UPLOAD_BYTES over the real Worker', () => {
  it('forwards the configured limit in connect.incoming up to 1 GiB', async () => {
    await withEnv({ DSH_SERVER_MAX_UPLOAD_BYTES: String(1024 ** 3) }, async () => {
      const stub = freshStub('upload-limit-1gib')
      const token = await login(stub)
      const host = await hello(stub, token, 'host')
      const client = await hello(stub, token, 'client')
      client.ws.send(JSON.stringify(createControlFrame('connect.request', {
        hostDeviceId: host.deviceId,
        preferredTransports: ['relay'],
      })))
      const incoming = await host.next()
      expect(incoming.type).toBe('connect.incoming')
      expect(incoming.payload.maxUploadBytes).toBe(1024 ** 3)
      host.ws.close(1000, 'done')
      client.ws.close(1000, 'done')
    })
  }, 30_000)

  it('omits the field when the variable is empty', async () => {
    await withEnv({ DSH_SERVER_MAX_UPLOAD_BYTES: '' }, async () => {
      const stub = freshStub('upload-limit-empty')
      const token = await login(stub)
      const host = await hello(stub, token, 'host')
      const client = await hello(stub, token, 'client')
      client.ws.send(JSON.stringify(createControlFrame('connect.request', {
        hostDeviceId: host.deviceId,
        preferredTransports: ['relay'],
      })))
      const incoming = await host.next()
      expect(incoming.type).toBe('connect.incoming')
      expect(incoming.payload).not.toHaveProperty('maxUploadBytes')
      host.ws.close(1000, 'done')
      client.ws.close(1000, 'done')
    })
  }, 30_000)
})
