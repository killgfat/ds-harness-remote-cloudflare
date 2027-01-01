import { describe, expect, it } from 'vitest'
import { SELF, env, runInDurableObject } from 'cloudflare:test'

const ACCOUNT = 'maid@example.com'
const PASSWORD = 'correct-horse-battery'

function call(path: string, init?: RequestInit) {
  return SELF.fetch('https://remote.test' + path, init)
}
function uuid() { return crypto.randomUUID() }
function identityKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
const hostDevice = () => ({ deviceId: uuid(), name: 'test-host', role: 'host' as const, platform: 'linux', identityKey: identityKey(), clientVersion: '0.6.4' })
const clientDevice = () => ({ deviceId: uuid(), name: 'test-client', role: 'client' as const, platform: 'web', identityKey: identityKey(), clientVersion: '0.6.4' })
const jsonPost = (body: unknown, token?: string) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
  body: JSON.stringify(body),
})

describe('self-hosted server on Workers', () => {
  it('reports health without auth', async () => {
    const res = await call('/health')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ status: 'ok' })
  })

  it('rejects a wrong password', async () => {
    const res = await call('/api/v1/auth/login', jsonPost({ email: ACCOUNT, password: 'nope-nope-nope' }))
    expect(res.status).toBe(401)
  })

  let session = ''
  it('logs in and returns a session token plus cookie', async () => {
    const res = await call('/api/v1/auth/login', jsonPost({ email: ACCOUNT, password: PASSWORD }))
    expect(res.status).toBe(200)
    const body: any = await res.json()
    expect(body.account).toBe(ACCOUNT)
    session = body.token
    expect(res.headers.get('set-cookie')).toContain('dsh_session=')
  })

  let hostTokens: any, clientTokens: any
  it('registers a host and a client device', async () => {
    const host = await call('/api/v1/devices/register', jsonPost({ v: 1, device: hostDevice() }, session))
    expect(host.status).toBe(200)
    hostTokens = await host.json()
    const client = await call('/api/v1/devices/register', jsonPost({ v: 1, device: clientDevice() }, session))
    expect(client.status).toBe(200)
    clientTokens = await client.json()
    expect(hostTokens.accessToken).toBeTruthy()
  })

  it('authenticates a device token and lists hosts', async () => {
    const me = await call('/api/v1/me', { headers: { authorization: 'Bearer ' + clientTokens.accessToken } })
    expect(me.status).toBe(200)
    const list = await call('/api/v1/devices', { headers: { authorization: 'Bearer ' + clientTokens.accessToken } })
    expect(list.status).toBe(200)
    const body: any = await list.json()
    expect(body.items).toHaveLength(1)
    expect(body.items[0].role).toBe('host')
    expect(body.items[0].identityKey).toBeUndefined()
  })

  it('rotates refresh tokens and recovers a lost response', async () => {
    const me: any = await (await call('/api/v1/me', { headers: { authorization: 'Bearer ' + clientTokens.accessToken } })).json()
    const payload = { deviceId: me.deviceId, refreshToken: clientTokens.refreshToken }
    const rotated = await call('/api/v1/auth/refresh', jsonPost(payload))
    expect(rotated.status).toBe(200)
    const next: any = await rotated.json()
    expect(next.accessToken).not.toBe(clientTokens.accessToken)
    // Default policy keeps the initial fixed refresh deadline across rotation.
    expect(next.refreshTokenExpiresAt).toBe(clientTokens.refreshTokenExpiresAt)
    // Replaying the consumed token returns the same successor instead of failing.
    const replay = await call('/api/v1/auth/refresh', jsonPost(payload))
    expect(replay.status).toBe(200)
    const replayed: any = await replay.json()
    expect(replayed.accessToken).toBe(next.accessToken)
    expect(replayed.refreshTokenExpiresAt).toBe(next.refreshTokenExpiresAt)
    clientTokens = next
  })

  it('rejects unauthenticated device calls', async () => {
    expect((await call('/api/v1/me')).status).toBe(401)
  })

  it('persists device state to Durable Object storage', async () => {
    const ns = (env as any).REMOTE
    const stub = ns.get(ns.idFromName('self-hosted-single-account'))
    const saved = await runInDurableObject(stub, async (_instance: any, state: any) => {
      const value: any = await state.storage.get('state')
      return { devices: Object.keys(value?.devices ?? {}).length, tokens: Object.keys(value?.tokens ?? {}).length, account: value?.account }
    })
    expect(saved.account).toBe(ACCOUNT)
    expect(saved.devices).toBeGreaterThanOrEqual(2)
    expect(saved.tokens).toBeGreaterThan(0)
  }, 20_000)
})
