import { describe, expect, it } from 'vitest'
import { env, SELF } from 'cloudflare:test'
import type { Env } from '../src/index.js'

describe('misconfiguration is diagnosable', () => {
  it('keeps the edge health check independent of the object', async () => {
    const res = await SELF.fetch('https://remote.test/health')
    expect(res.status).toBe(200)
  })

  it.each([
    ['DSH_SERVER_PASSWORD', ''],
    ['DSH_SERVER_CLOUDFLARE_TURN_API_TOKEN', ''],
    ['DSH_SERVER_STUN_URLS', 'invalid-private-value'],
    ['DSH_SERVER_CLOUDFLARE_TURN_TTL_SECONDS', 'invalid-private-value'],
  ] as const)('reports 503 without echoing the value of %s', async (name, value) => {
    // Each configuration needs its own instance so boot() sees the new bindings.
    const bindings = env as Env
    const saved = bindings[name]
    try {
      bindings[name] = value
      const stub = bindings.REMOTE.get(bindings.REMOTE.idFromName('config-' + name))
      const res = await stub.fetch('https://remote.test/api/v1/auth/me')
      expect(res.status).toBe(503)
      const body = await res.json<{ error: { code: string; message: string } }>()
      expect(body.error.code).toBe('SERVER_MISCONFIGURED')
      expect(body.error.message).toContain(name)
      expect(body.error.message).not.toContain('invalid-private-value')
    } finally {
      if (saved === undefined) delete bindings[name]
      else bindings[name] = saved
    }
  })
})
