import { describe, expect, it } from 'vitest'
import { SELF, env, evictDurableObject, runInDurableObject } from 'cloudflare:test'
import type { Env } from '../src/index.js'
import { hash } from '../src/store.js'

const ACCOUNT = 'maid@example.com'
const PASSWORD = 'correct-horse-battery'
const DAY = 86_400_000

// This file runs in its own isolated Worker storage. Enable sliding renewal
// before the first Durable Object boot so RemoteServer reads the binding.
const bindings = env as Env
bindings.DSH_SERVER_REFRESH_SLIDING_ENABLED = 'true'

function call(path: string, init?: RequestInit) {
  return SELF.fetch('https://remote.test' + path, init)
}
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
const stub = () => {
  const ns = (env as any).REMOTE
  return ns.get(ns.idFromName('self-hosted-single-account'))
}

async function loginAndRegister() {
  const login = await call('/api/v1/auth/login', jsonPost({ email: ACCOUNT, password: PASSWORD }))
  expect(login.status).toBe(200)
  const session = (await login.json() as any).token
  const device = { deviceId: uuid(), name: 'sliding-host', role: 'host' as const, platform: 'linux', identityKey: identityKey(), clientVersion: '0.6.4' }
  const reg = await call('/api/v1/devices/register', jsonPost({ v: 1, device }, session))
  expect(reg.status).toBe(200)
  return { device, tokens: await reg.json() as any }
}

describe('Durable Object sliding refresh policy', () => {
  it('slides expiry, persists recovery metadata and replays across eviction', async () => {
    const { device, tokens: initial } = await loginAndRegister()
    const now = Date.now()
    expect(initial.refreshTokenExpiresAt).toBeGreaterThanOrEqual(now + 30 * DAY - 5000)
    expect(initial.refreshTokenExpiresAt).toBeLessThanOrEqual(now + 30 * DAY + 5000)

    // Age the initial grant to prove rotation slides from now while keeping the
    // original grant start timestamp.
    const originalStart = now - 20 * DAY
    await runInDurableObject(stub(), async (_instance: any, state: any) => {
      const saved: any = await state.storage.get('state')
      const record = saved.tokens[hash(initial.refreshToken)]
      record.startedAt = originalStart
      record.expires = now + 10 * DAY
      await state.storage.put('state', saved)
    })
    await evictDurableObject(stub())

    const refreshPayload = { deviceId: device.deviceId, refreshToken: initial.refreshToken }
    const rotatedRes = await call('/api/v1/auth/refresh', jsonPost(refreshPayload))
    expect(rotatedRes.status).toBe(200)
    const rotated: any = await rotatedRes.json()
    const rotatedAt = Date.now()
    expect(rotated.refreshTokenExpiresAt).toBeGreaterThanOrEqual(rotatedAt + 30 * DAY - 5000)
    expect(rotated.refreshTokenExpiresAt).toBeLessThanOrEqual(rotatedAt + 30 * DAY + 5000)

    const saved = await runInDurableObject(stub(), async (_instance: any, state: any) => {
      const value: any = await state.storage.get('state')
      return {
        rotated: value.tokens[hash(rotated.refreshToken)],
        predecessor: value.tokens[hash(initial.refreshToken)],
      }
    })
    expect(saved.rotated.startedAt).toBe(originalStart)
    expect(saved.rotated.expires).toBe(rotated.refreshTokenExpiresAt)
    expect(saved.predecessor.used).toBe(true)
    expect(saved.predecessor.recovery.refreshExpires).toBe(rotated.refreshTokenExpiresAt)

    // A lost refresh response replays the exact same successor after eviction.
    await evictDurableObject(stub())
    const replay = await call('/api/v1/auth/refresh', jsonPost(refreshPayload))
    expect(replay.status).toBe(200)
    expect(await replay.json()).toEqual(rotated)
  })

  it('returns token-expired when replaying a consumed token whose successor expired', async () => {
    const { device, tokens: initial } = await loginAndRegister()
    const rotatedRes = await call('/api/v1/auth/refresh', jsonPost({
      deviceId: device.deviceId,
      refreshToken: initial.refreshToken,
    }))
    expect(rotatedRes.status).toBe(200)
    const rotated: any = await rotatedRes.json()

    await runInDurableObject(stub(), async (_instance: any, state: any) => {
      const saved: any = await state.storage.get('state')
      const predecessor = saved.tokens[hash(initial.refreshToken)]
      const successor = saved.tokens[hash(rotated.refreshToken)]
      predecessor.expires = Date.now() + DAY
      predecessor.recovery.refreshExpires = Date.now() - 1
      successor.expires = Date.now() - 1
      await state.storage.put('state', saved)
    })
    await evictDurableObject(stub())

    const replay = await call('/api/v1/auth/refresh', jsonPost({
      deviceId: device.deviceId,
      refreshToken: initial.refreshToken,
    }))
    expect(replay.status).toBe(401)
    expect((await replay.json() as any).error.code).toBe('TOKEN_EXPIRED')
  })
})
