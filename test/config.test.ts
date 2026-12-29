import { describe, expect, it } from 'vitest'
import { env, SELF } from 'cloudflare:test'
import type { Env } from '../src/index.js'
import { parseMaxUploadBytes } from '../src/config.js'
import { MAX_WORKSPACE_UPLOAD_BYTES } from '../src/protocol/index.js'

describe('parseMaxUploadBytes', () => {
  it('treats unset or empty values as the plugin default', () => {
    expect(parseMaxUploadBytes(undefined)).toBeUndefined()
    expect(parseMaxUploadBytes('')).toBeUndefined()
    expect(parseMaxUploadBytes('   ')).toBeUndefined()
  })

  it('accepts integers from 1 byte through 1 GiB', () => {
    expect(parseMaxUploadBytes('1')).toBe(1)
    expect(parseMaxUploadBytes(20 * 1024 * 1024)).toBe(20 * 1024 * 1024)
    expect(parseMaxUploadBytes(String(MAX_WORKSPACE_UPLOAD_BYTES))).toBe(MAX_WORKSPACE_UPLOAD_BYTES)
    expect(MAX_WORKSPACE_UPLOAD_BYTES).toBe(1024 ** 3)
  })

  it('rejects zero, fractions and values above 1 GiB', () => {
    for (const value of ['0', '-1', '1.5', 'abc', String(MAX_WORKSPACE_UPLOAD_BYTES + 1)]) {
      expect(() => parseMaxUploadBytes(value)).toThrow(/DSH_SERVER_MAX_UPLOAD_BYTES/)
    }
  })
})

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
    ['DSH_SERVER_MAX_UPLOAD_BYTES', 'invalid-private-value'],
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
