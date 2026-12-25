import { describe, expect, it } from 'vitest'
import { SELF, env, runInDurableObject } from 'cloudflare:test'

// Account-level device management: PATCH /api/v1/account/devices/{id} (rename)
// and DELETE /api/v1/account/devices/{id} (revoke). Semantics follow
// apps/server/src/server.ts: an account session may rename any host, and a
// client device token alone may rename a host too; a host token may not. Only
// an account session may revoke.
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
const hostDevice = () => ({ deviceId: uuid(), name: 'account-host', role: 'host' as const, platform: 'linux', identityKey: identityKey(), clientVersion: '0.6.4' })
const clientDevice = () => ({ deviceId: uuid(), name: 'account-client', role: 'client' as const, platform: 'web', identityKey: identityKey(), clientVersion: '0.6.4' })
const jsonPost = (body: unknown, token?: string) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
  body: JSON.stringify(body),
})
const jsonMethod = (method: string, body: unknown, token?: string) => ({
  method,
  headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
  body: JSON.stringify(body),
})

describe('account device rename and revoke', () => {
  let session = ''
  let host: any = hostDevice()
  let hostTokens: any
  let client: any = clientDevice()
  let clientTokens: any

  it('logs in and registers a host plus a client', async () => {
    const login = await call('/api/v1/auth/login', jsonPost({ email: ACCOUNT, password: PASSWORD }))
    expect(login.status).toBe(200)
    session = (await login.json() as any).token
    const registeredHost = await call('/api/v1/devices/register', jsonPost({ v: 1, device: host }, session))
    expect(registeredHost.status).toBe(200)
    hostTokens = await registeredHost.json()
    const registeredClient = await call('/api/v1/devices/register', jsonPost({ v: 1, device: client }, session))
    expect(registeredClient.status).toBe(200)
    clientTokens = await registeredClient.json()
  })

  it('renames a host from an account session and persists the new name', async () => {
    const res = await call('/api/v1/account/devices/' + host.deviceId, jsonMethod('PATCH', { name: '  renamed-host  ' }, session))
    expect(res.status).toBe(200)
    // The route echoes the trimmed name, not the descriptor.
    expect(await res.json()).toEqual({ name: 'renamed-host' })
    const ns = (env as any).REMOTE
    const stub = ns.get(ns.idFromName('self-hosted-single-account'))
    const saved = await runInDurableObject(stub, async (_instance: any, state: any) => {
      const value: any = await state.storage.get('state')
      return value?.devices?.[host.deviceId]?.descriptor?.name
    })
    expect(saved).toBe('renamed-host')
  })

  it('renames a host from a client device token without a session', async () => {
    const res = await call('/api/v1/account/devices/' + host.deviceId, jsonMethod('PATCH', { name: 'client-renamed' }, clientTokens.accessToken))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ name: 'client-renamed' })
  })

  it('rejects an unauthenticated rename at the edge', async () => {
    const res = await call('/api/v1/account/devices/' + host.deviceId, jsonMethod('PATCH', { name: 'nope' }))
    expect(res.status).toBe(401)
  })

  it('refuses a host device token as the source of a rename', async () => {
    const res = await call('/api/v1/account/devices/' + host.deviceId, jsonMethod('PATCH', { name: 'host-attempt' }, hostTokens.accessToken))
    expect(res.status).toBe(403)
    expect((await res.json() as any).error.code).toBe('MEMBERSHIP_REQUIRED')
  })

  it('refuses to rename another client device', async () => {
    const res = await call('/api/v1/account/devices/' + client.deviceId, jsonMethod('PATCH', { name: 'client-rename' }, session))
    expect(res.status).toBe(403)
    expect((await res.json() as any).error.code).toBe('MEMBERSHIP_REQUIRED')
  })

  it('rejects an empty or oversized name', async () => {
    const blank = await call('/api/v1/account/devices/' + host.deviceId, jsonMethod('PATCH', { name: '   ' }, session))
    expect(blank.status).toBe(400)
    expect((await blank.json() as any).error.code).toBe('INVALID_MESSAGE')
    const tooLong = await call('/api/v1/account/devices/' + host.deviceId, jsonMethod('PATCH', { name: 'a'.repeat(129) }, session))
    expect(tooLong.status).toBe(400)
    // 128 bytes is exactly the protocol limit (MAX_DEVICE_NAME_LENGTH).
    const atLimit = await call('/api/v1/account/devices/' + host.deviceId, jsonMethod('PATCH', { name: 'a'.repeat(128) }, session))
    expect(atLimit.status).toBe(200)
  })

  it('answers 404 for an unknown device', async () => {
    const res = await call('/api/v1/account/devices/' + uuid(), jsonMethod('PATCH', { name: 'ghost' }, session))
    expect(res.status).toBe(404)
    expect((await res.json() as any).error.code).toBe('DEVICE_NOT_FOUND')
  })

  it('rejects an unauthenticated revoke at the edge', async () => {
    const res = await call('/api/v1/account/devices/' + host.deviceId, { method: 'DELETE' })
    expect(res.status).toBe(401)
  })

  it('revokes a host from an account session and kills its tokens', async () => {
    const res = await call('/api/v1/account/devices/' + host.deviceId, { method: 'DELETE', headers: { authorization: 'Bearer ' + session } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'revoked' })
    // Revoking drops every token of that device, so its bearer stops working.
    const me = await call('/api/v1/me', { headers: { authorization: 'Bearer ' + hostTokens.accessToken } })
    expect(me.status).toBe(401)
    expect((await me.json() as any).error.code).toBe('AUTH_INVALID')
    // Revoking twice is a state error, not a silent success.
    const again = await call('/api/v1/account/devices/' + host.deviceId, { method: 'DELETE', headers: { authorization: 'Bearer ' + session } })
    expect(again.status).toBe(403)
    expect((await again.json() as any).error.code).toBe('DEVICE_REVOKED')
  })
})