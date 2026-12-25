import { describe, expect, it } from 'vitest'
import { SELF, env, evictDurableObject, runInDurableObject } from 'cloudflare:test'
import { AccountSessions, ACCOUNT_SESSIONS_KEY, type AccountSessionsStorage } from '../src/sessions.js'
import { hash } from '../src/store.js'

const ACCOUNT = 'maid@example.com'
const PASSWORD = 'correct-horse-battery'

function call(path: string, init?: RequestInit) { return SELF.fetch('https://remote.test' + path, init) }
function uuid() { return crypto.randomUUID() }
function identityKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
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
const stub = () => {
  const ns = (env as any).REMOTE
  return ns.get(ns.idFromName('self-hosted-single-account'))
}
async function login() {
  const res = await call('/api/v1/auth/login', jsonPost({ email: ACCOUNT, password: PASSWORD }))
  expect(res.status).toBe(200)
  return await res.json() as any
}
const hostDevice = () => ({ deviceId: uuid(), name: 'sess-host', role: 'host' as const, platform: 'linux', identityKey: identityKey(), clientVersion: '0.6.4' })
async function meStatus(token: string): Promise<number> {
  const res = await call('/api/v1/auth/me', { headers: { authorization: 'Bearer ' + token } })
  await res.text()
  return res.status
}

describe('account sessions', () => {
  it('uses an 8h expiry with a matching cookie and survives eviction', async () => {
    const before = Date.now()
    const res = await call('/api/v1/auth/login', jsonPost({ email: ACCOUNT, password: PASSWORD }))
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.expiresAt).toBeGreaterThanOrEqual(before + 8 * 3600_000)
    expect(body.expiresAt).toBeLessThanOrEqual(Date.now() + 8 * 3600_000)
    expect(res.headers.get('set-cookie')).toContain('Max-Age=28800')
    expect(await meStatus(body.token)).toBe(200)

    await evictDurableObject(stub())
    expect(await meStatus(body.token)).toBe(200)
    const cookie = await call('/api/v1/auth/me', { headers: { cookie: 'dsh_session=' + body.token } })
    await cookie.text()
    expect(cookie.status).toBe(200)
  })

  it('persists logout so the token stays invalid after eviction', async () => {
    const { token } = await login()
    const out = await call('/api/v1/auth/logout', { method: 'POST', headers: { authorization: 'Bearer ' + token } })
    expect(out.status).toBe(200)
    await out.json()
    expect(await meStatus(token)).toBe(401)
    await evictDurableObject(stub())
    const after = await call('/api/v1/auth/me', { headers: { authorization: 'Bearer ' + token } })
    expect(after.status).toBe(401)
    expect((await after.json() as any).error.code).toBe('ACCOUNT_AUTH_REQUIRED')
  })

  it('keeps every session created by concurrent logins', async () => {
    const logins = await Promise.all(Array.from({ length: 5 }, () => login()))
    await evictDurableObject(stub())
    for (const { token } of logins) expect(await meStatus(token)).toBe(200)
  })

  it('rejects an expired session and cleans it up on the next login', async () => {
    const { token } = await login()
    const digest = hash(token)
    await runInDurableObject(stub(), async (_instance: any, state: any) => {
      const record: any = await state.storage.get(ACCOUNT_SESSIONS_KEY)
      record[digest] = Date.now() - 1000
      await state.storage.put(ACCOUNT_SESSIONS_KEY, record)
    })
    await evictDurableObject(stub())
    expect(await meStatus(token)).toBe(401)

    const next = await login()
    expect(await meStatus(next.token)).toBe(200)
    const stored = await runInDurableObject(stub(), async (_instance: any, state: any) => await state.storage.get(ACCOUNT_SESSIONS_KEY) as Record<string, number>)
    expect(stored[digest]).toBeUndefined()
  })

  it('enforces the 256-session limit and drops expired slots before counting', async () => {
    const record: Record<string, number> = {}
    const future = Date.now() + 3600_000
    for (let i = 0; i < 256; i++) record['fill-' + i] = i === 0 ? Date.now() - 1 : future
    await runInDurableObject(stub(), async (_instance: any, state: any) => {
      await state.storage.put(ACCOUNT_SESSIONS_KEY, record)
    })
    await evictDurableObject(stub())
    // One entry is expired, so the 256th slot is free.
    const ok = await login()
    expect(await meStatus(ok.token)).toBe(200)

    await runInDurableObject(stub(), async (_instance: any, state: any) => {
      const stored: Record<string, number> = {}
      for (let i = 0; i < 256; i++) stored['live-' + i] = Date.now() + 3600_000
      await state.storage.put(ACCOUNT_SESSIONS_KEY, stored)
    })
    await evictDurableObject(stub())
    const full = await call('/api/v1/auth/login', jsonPost({ email: ACCOUNT, password: PASSWORD }))
    expect(full.status).toBe(429)
    expect((await full.json() as any).error.code).toBe('RATE_LIMITED')
    // Leave a clean slate for the remaining tests: deleting storage alone does
    // not clear the live instance's cached map, so evict afterwards.
    await runInDurableObject(stub(), async (_instance: any, state: any) => state.storage.delete(ACCOUNT_SESSIONS_KEY))
    await evictDurableObject(stub())
  })

  it('invalidates sessions and device tokens but keeps the device registry when the password changes', async () => {
    const { token } = await login()
    const host = hostDevice()
    const reg = await call('/api/v1/devices/register', jsonPost({ v: 1, device: host }, token))
    expect(reg.status).toBe(200)
    const hostTokens = await reg.json() as any
    const deviceMe = await call('/api/v1/me', { headers: { authorization: 'Bearer ' + hostTokens.accessToken } })
    expect(deviceMe.status).toBe(200)
    await deviceMe.text()

    await runInDurableObject(stub(), async (_instance: any, state: any) => {
      const value: any = await state.storage.get('state')
      await state.storage.put('state', { ...value, verifier: 'old-password-verifier' })
    })
    await evictDurableObject(stub())
    expect(await meStatus(token)).toBe(401)
    const staleDevice = await call('/api/v1/me', { headers: { authorization: 'Bearer ' + hostTokens.accessToken } })
    await staleDevice.text()
    expect(staleDevice.status).toBe(401)
    const saved = await runInDurableObject(stub(), async (_instance: any, state: any) => ({
      state: await state.storage.get('state'),
      sessions: await state.storage.get(ACCOUNT_SESSIONS_KEY),
    }))
    expect(saved.state.verifier).not.toBe('old-password-verifier')
    // Original semantics: a password change revokes tokens and account sessions
    // but keeps registered devices; only an account change clears the registry.
    expect(saved.state.devices[host.deviceId]?.descriptor.name).toBe('sess-host')
    expect(saved.state.tokens).toEqual({})
    expect(saved.sessions).toBeUndefined()
  })

  it('invalidates sessions and registry when the account changes', async () => {
    const { token } = await login()
    const host = hostDevice()
    const reg = await call('/api/v1/devices/register', jsonPost({ v: 1, device: host }, token))
    expect(reg.status).toBe(200)
    const hostTokens = await reg.json() as any

    await runInDurableObject(stub(), async (_instance: any, state: any) => {
      const value: any = await state.storage.get('state')
      await state.storage.put('state', { ...value, account: 'old@example.com' })
    })
    await evictDurableObject(stub())
    expect(await meStatus(token)).toBe(401)
    const staleDevice = await call('/api/v1/me', { headers: { authorization: 'Bearer ' + hostTokens.accessToken } })
    await staleDevice.text()
    expect(staleDevice.status).toBe(401)
    const saved = await runInDurableObject(stub(), async (_instance: any, state: any) => ({
      state: await state.storage.get('state'),
      sessions: await state.storage.get(ACCOUNT_SESSIONS_KEY),
    }))
    expect(saved.state.account).toBe(ACCOUNT)
    expect(saved.state.devices).toEqual({})
    expect(saved.state.tokens).toEqual({})
    expect(saved.sessions).toBeUndefined()
  })

  it('keeps both rename paths working with a lazy-loaded session after eviction', async () => {
    const session = await login()
    const host = hostDevice()
    const client = { deviceId: uuid(), name: 'sess-client', role: 'client' as const, platform: 'web', identityKey: identityKey(), clientVersion: '0.6.4' }
    const hostReg = await call('/api/v1/devices/register', jsonPost({ v: 1, device: host }, session.token))
    expect(hostReg.status).toBe(200)
    const hostTokens = await hostReg.json() as any
    const clientReg = await call('/api/v1/devices/register', jsonPost({ v: 1, device: client }, session.token))
    expect(clientReg.status).toBe(200)
    const clientTokens = await clientReg.json() as any

    await evictDurableObject(stub())
    const bySession = await call('/api/v1/account/devices/' + host.deviceId, jsonMethod('PATCH', { name: 'by-session' }, session.token))
    expect(bySession.status).toBe(200)
    await bySession.json()
    const byClient = await call('/api/v1/account/devices/' + host.deviceId, jsonMethod('PATCH', { name: 'by-client' }, clientTokens.accessToken))
    expect(byClient.status).toBe(200)
    await byClient.json()
    const byHost = await call('/api/v1/account/devices/' + host.deviceId, jsonMethod('PATCH', { name: 'by-host' }, hostTokens.accessToken))
    expect(byHost.status).toBe(403)
    await byHost.json()
    expect(await meStatus(session.token)).toBe(200)
  })
})

describe('AccountSessions persistence failures', () => {
  function memoryStorage(): { storage: AccountSessionsStorage; fail: { value: boolean }; data: Map<string, unknown> } {
    const data = new Map<string, unknown>()
    const fail = { value: false }
    const storage: AccountSessionsStorage = {
      async get<T>(key: string) { return structuredClone(data.get(key)) as T | undefined },
      async put<T>(key: string, value: T) {
        if (fail.value) throw new Error('simulated storage failure')
        data.set(key, structuredClone(value))
      },
      async delete(key: string) {
        if (fail.value) throw new Error('simulated storage failure')
        return data.delete(key)
      },
    }
    return { storage, fail, data }
  }

  it('does not confirm create or delete when storage fails', async () => {
    const { storage, fail } = memoryStorage()
    const sessions = new AccountSessions(storage)
    await sessions.create('existing')
    expect(await sessions.has('existing')).toBe(true)

    fail.value = true
    await expect(sessions.create('new')).rejects.toThrow('simulated storage failure')
    expect(await sessions.has('new')).toBe(false)
    await expect(sessions.delete('existing')).rejects.toThrow('simulated storage failure')
    expect(await sessions.has('existing')).toBe(true)
  })

  it('serializes concurrent mutations without losing entries', async () => {
    const data = new Map<string, unknown>()
    const storage: AccountSessionsStorage = {
      async get<T>(key: string) { return structuredClone(data.get(key)) as T | undefined },
      async put<T>(key: string, value: T) {
        await new Promise(resolve => setTimeout(resolve, 5))
        data.set(key, structuredClone(value))
      },
      async delete(key: string) { return data.delete(key) },
    }
    const sessions = new AccountSessions(storage)
    await Promise.all(['a', 'b', 'c'].map(digest => sessions.create(digest)))
    expect(await sessions.has('a')).toBe(true)
    expect(await sessions.has('b')).toBe(true)
    expect(await sessions.has('c')).toBe(true)
    const stored = data.get(ACCOUNT_SESSIONS_KEY) as Record<string, number>
    expect(Object.keys(stored).sort()).toEqual(['a', 'b', 'c'])
  })
})
