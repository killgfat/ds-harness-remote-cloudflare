import { describe, expect, it, vi } from 'vitest'
import { env, evictDurableObject, runInDurableObject } from 'cloudflare:test'
import type { Env } from '../src/index.js'
import { createHmac } from 'node:crypto'
import {
  buildIceServers,
  CLOUDFLARE_TURN_API_ORIGIN,
  isTurnEnabled,
  parseIceConfig,
  type IceFetcher,
} from '../src/ice.js'

const hmac = (secret: string, data: string) => createHmac('sha1', secret).update(data).digest('base64')

function cloudflareEnv(extra: Record<string, string> = {}) {
  return {
    DSH_SERVER_CLOUDFLARE_TURN_KEY_ID: 'key-abc',
    DSH_SERVER_CLOUDFLARE_TURN_API_TOKEN: 'token-xyz',
    ...extra,
  }
}

/** A fetcher that records calls and answers with a realistic CF payload. */
function stubFetcher(): IceFetcher & { calls: Array<{ input: string; init: any }> } {
  const calls: Array<{ input: string; init: any }> = []
  const fetcher = (async (input: string, init: any) => {
    calls.push({ input, init })
    return {
      ok: true,
      status: 201,
      text: async () => JSON.stringify({
        iceServers: [
          { urls: ['stun:stun.cloudflare.com:3478'] },
          {
            urls: [
              'turn:turn.cloudflare.com:3478?transport=udp',
              'turn:turn.cloudflare.com:443?transport=udp',
              'turns:turn.cloudflare.com:5349?transport=tcp',
            ],
            username: 'cf-user',
            credential: 'cf-cred',
          },
        ],
      }),
    }
  }) as IceFetcher & { calls: Array<{ input: string; init: any }> }
  fetcher.calls = calls
  return fetcher
}

describe('parseIceConfig', () => {
  it('leaves TURN disabled with an empty environment', () => {
    const config = parseIceConfig({})
    expect(isTurnEnabled(config)).toBe(false)
    expect(config.cloudflare).toBeUndefined()
  })

  it('accepts a complete coturn shared-secret configuration', () => {
    const config = parseIceConfig({
      DSH_SERVER_TURN_URLS: 'turn:coturn.example.com:3478',
      DSH_SERVER_TURN_SECRET: 's3cret',
    })
    expect(isTurnEnabled(config)).toBe(true)
    expect(config.turnTtlSeconds).toBe(300)
  })

  it('rejects a partial coturn configuration instead of advertising TURN it cannot serve', () => {
    expect(() => parseIceConfig({ DSH_SERVER_TURN_URLS: 'turn:coturn.example.com:3478' })).toThrow(/requires DSH_SERVER_TURN_SECRET/)
    expect(() => parseIceConfig({ DSH_SERVER_TURN_SECRET: 's3cret' })).toThrow(/DSH_SERVER_TURN_URLS is required/)
    expect(() => parseIceConfig({ DSH_SERVER_TURN_USERNAME: 'u', DSH_SERVER_TURN_URLS: 'turn:a:3478' })).toThrow(/configured together/)
  })

  it('rejects mixing coturn and Cloudflare providers', () => {
    expect(() => parseIceConfig({
      ...cloudflareEnv(),
      DSH_SERVER_TURN_URLS: 'turn:coturn.example.com:3478',
      DSH_SERVER_TURN_SECRET: 's3cret',
    })).toThrow(/not both/)
  })

  it('rejects a half-configured Cloudflare provider', () => {
    expect(() => parseIceConfig({ DSH_SERVER_CLOUDFLARE_TURN_KEY_ID: 'key-abc' })).toThrow(/configured together/)
  })

  it('defaults the Cloudflare TTL to 24h and honours an override', () => {
    expect(parseIceConfig(cloudflareEnv()).cloudflare?.ttlSeconds).toBe(86_400)
    expect(parseIceConfig(cloudflareEnv({ DSH_SERVER_CLOUDFLARE_TURN_TTL_SECONDS: '3600' })).cloudflare?.ttlSeconds).toBe(3600)
    expect(() => parseIceConfig(cloudflareEnv({ DSH_SERVER_CLOUDFLARE_TURN_TTL_SECONDS: '999999' }))).toThrow(/between 60 and 172800/)
  })

  it('enables TURN for the Cloudflare provider without any TURN URL', () => {
    const config = parseIceConfig(cloudflareEnv())
    expect(isTurnEnabled(config)).toBe(true)
    expect(config.turnUrls).toHaveLength(0)
  })
})

describe('buildIceServers', () => {
  it('computes the coturn REST credential from the shared secret', async () => {
    const config = parseIceConfig({
      DSH_SERVER_STUN_URLS: 'stun:stun.example.com:3478',
      DSH_SERVER_TURN_URLS: 'turn:coturn.example.com:3478',
      DSH_SERVER_TURN_SECRET: 's3cret',
      DSH_SERVER_TURN_TTL_SECONDS: '600',
    })
    const now = 1_700_000_000_000
    const servers = await buildIceServers(config, 'device-1', { now, hmacSha1Base64: hmac })
    expect(servers).toHaveLength(2)
    expect(servers[0]).toEqual({ urls: 'stun:stun.example.com:3478' })
    const turn = servers[1]!
    const expectedName = `${Math.floor(now / 1000) + 600}:device-1`
    expect(turn.username).toBe(expectedName)
    expect(turn.credential).toBe(hmac('s3cret', expectedName))
  })

  it('passes a static pair through unchanged', async () => {
    const config = parseIceConfig({
      DSH_SERVER_TURN_URLS: 'turn:coturn.example.com:3478',
      DSH_SERVER_TURN_USERNAME: 'user',
      DSH_SERVER_TURN_PASSWORD: 'pass',
    })
    const servers = await buildIceServers(config, 'device-1')
    expect(servers).toEqual([{ urls: 'turn:coturn.example.com:3478', username: 'user', credential: 'pass' }])
  })

  it('exchanges the Cloudflare key for its iceServers array', async () => {
    const config = parseIceConfig(cloudflareEnv())
    const fetcher = stubFetcher()
    const servers = await buildIceServers(config, 'device-1', { fetchImpl: fetcher })

    expect(fetcher.calls).toHaveLength(1)
    expect(fetcher.calls[0]!.input).toBe(`${CLOUDFLARE_TURN_API_ORIGIN}/v1/turn/keys/key-abc/credentials/generate-ice-servers`)
    expect(fetcher.calls[0]!.init.method).toBe('POST')
    expect(fetcher.calls[0]!.init.headers.authorization).toBe('Bearer token-xyz')
    expect(JSON.parse(fetcher.calls[0]!.init.body)).toEqual({ ttl: 86_400, customIdentifier: 'device-1' })

    expect(servers).toHaveLength(2)
    expect(servers[0]!.urls).toBe('stun:stun.cloudflare.com:3478')
    expect(servers[1]!.urls).toHaveLength(3)
    expect(servers[1]!.username).toBe('cf-user')
    expect(servers[1]!.credential).toBe('cf-cred')
  })

  it('sanitises the custom identifier Cloudflare will see', async () => {
    const config = parseIceConfig(cloudflareEnv())
    const fetcher = stubFetcher()
    await buildIceServers(config, 'weird/device id!!', { fetchImpl: fetcher })
    expect(JSON.parse(fetcher.calls[0]!.init.body).customIdentifier).toBe('weirddeviceid')
  })

  it('merges a configured STUN URL ahead of the Cloudflare list', async () => {
    const config = parseIceConfig(cloudflareEnv({ DSH_SERVER_STUN_URLS: 'stun:self.example.com:3478' }))
    const servers = await buildIceServers(config, 'device-1', { fetchImpl: stubFetcher() })
    expect(servers[0]).toEqual({ urls: 'stun:self.example.com:3478' })
    expect(servers).toHaveLength(3)
  })

  it('reuses one credential per device until the TTL is nearly up', async () => {
    const config = parseIceConfig(cloudflareEnv())
    const fetcher = stubFetcher()
    const cache = new Map()
    const now = 1_700_000_000_000
    await buildIceServers(config, 'device-1', { now, fetchImpl: fetcher, cache })
    await buildIceServers(config, 'device-1', { now: now + 60_000, fetchImpl: fetcher, cache })
    expect(fetcher.calls).toHaveLength(1)
    // Past the TTL the memo must be discarded and a fresh credential issued.
    await buildIceServers(config, 'device-1', { now: now + 86_400_000, fetchImpl: fetcher, cache })
    expect(fetcher.calls).toHaveLength(2)
    // A different device never shares the memo.
    await buildIceServers(config, 'device-2', { now, fetchImpl: fetcher, cache })
    expect(fetcher.calls).toHaveLength(3)
  })

  it('surfaces a provider failure instead of handing out an unusable list', async () => {
    const config = parseIceConfig(cloudflareEnv())
    const failing: IceFetcher = async () => ({ ok: false, status: 403, text: async () => '{}' })
    await expect(buildIceServers(config, 'device-1', { fetchImpl: failing })).rejects.toThrow(/HTTP 403/)
  })

  it('rejects a provider response that carries no iceServers', async () => {
    const config = parseIceConfig(cloudflareEnv())
    const empty: IceFetcher = async () => ({ ok: true, status: 201, text: async () => '{"iceServers":[]}' })
    await expect(buildIceServers(config, 'device-1', { fetchImpl: empty })).rejects.toThrow(/no iceServers/)
  })
})

describe('Cloudflare TURN storage', () => {
  it('persists a renewal, then reuses it after eviction without an extra provider call', async () => {
    const config = parseIceConfig(cloudflareEnv({ DSH_SERVER_CLOUDFLARE_TURN_TTL_SECONDS: '60' }))
    const fetchImpl = stubFetcher()
    const cache = new Map()
    const records = new Map()
    const storage = {
      get: vi.fn(async (key: string) => records.get(key)),
      put: vi.fn(async (key: string, value: unknown) => { records.set(key, structuredClone(value)) }),
    }
    const build = (now: number) => buildIceServers(config, 'device', { now, cache, storage, fetchImpl })
    await build(0)
    await build(10_000)
    expect(storage.put).toHaveBeenCalledTimes(1)
    const renewed = await build(60_000)
    expect(storage.put).toHaveBeenCalledTimes(2)
    expect(records.get('rt:ice:device').expiresAt).toBeGreaterThan(60_000)
    cache.clear()
    expect(await build(61_000)).toEqual(renewed)
    expect(fetchImpl.calls).toHaveLength(2)
    expect(storage.put).toHaveBeenCalledTimes(2)
    expect(storage.get).toHaveBeenCalledTimes(2)
  })

  it('coalesces negotiations and restores renewed credentials on a real DO wake', async () => {
    const ns = (env as Env).REMOTE
    const stub = ns.get(ns.idFromName('turn-renewal'))
    const deviceId = crypto.randomUUID()
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ iceServers: [{ urls: 'turn:example.com', username: 'renewed' }] }))
    try {
      const read = () => runInDurableObject(stub, async (instance: any) => {
        await instance.ready
        return instance.iceForDevice(deviceId)
      })
      await runInDurableObject(stub, async (instance: any, state) => {
        await instance.ready
        const stale = { servers: [], expiresAt: Date.now() - 1 }
        instance.iceCache.set(deviceId, stale)
        await state.storage.put('rt:ice:' + deviceId, stale)
        await Promise.all([instance.iceForDevice(deviceId), instance.iceForDevice(deviceId)])
      })
      expect(fetcher).toHaveBeenCalledTimes(1)
      await evictDurableObject(stub)
      expect(await read()).toEqual([{ urls: 'turn:example.com', username: 'renewed' }])
      expect(fetcher).toHaveBeenCalledTimes(1)
    } finally {
      fetcher.mockRestore()
    }
  })

  it('does not cache a credential when persistence fails', async () => {
    const config = parseIceConfig(cloudflareEnv())
    const cache = new Map()
    const storage = {
      get: async () => undefined,
      put: async () => { throw new Error('storage unavailable') },
    }
    await expect(buildIceServers(config, 'device', { storage, cache, fetchImpl: stubFetcher() }))
      .rejects.toThrow('storage unavailable')
    expect(cache.size).toBe(0)
  })
})
