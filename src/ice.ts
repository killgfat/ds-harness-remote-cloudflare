/**
 * Public ICE configuration for the self-hosted Server.
 *
 * Two mutually exclusive TURN providers are supported:
 *
 * - A self-hosted coturn: the Server computes short-lived REST credentials
 *   locally (`base64(HMAC-SHA1(secret, "<expiry>:<deviceId>"))`) or passes a
 *   static pair through. `DSH_SERVER_TURN_SECRET` never leaves the process.
 * - Cloudflare Realtime TURN: credentials cannot be computed locally, so the
 *   Server exchanges its TURN key for a ready-made `iceServers` array over the
 *   Cloudflare API. The API token never leaves the process either.
 *
 * STUN/TURN URLs are deployment configuration because this repository does
 * not hardcode public relay or TURN addresses.
 */
export interface CloudflareTurnConfig {
  readonly keyId: string
  readonly apiToken: string
  readonly ttlSeconds: number
}

export interface IceConfig {
  readonly stunUrls: readonly string[]
  readonly turnUrls: readonly string[]
  readonly turnSecret: string | undefined
  /** Static TURN credentials for deployments that cannot use a shared secret. */
  readonly turnUsername: string | undefined
  readonly turnPassword: string | undefined
  readonly turnTtlSeconds: number
  /** Present when Cloudflare Realtime TURN is the configured provider. */
  readonly cloudflare: CloudflareTurnConfig | undefined
}

export interface IceServer {
  urls: string | string[]
  username?: string
  credential?: string
}

export const DEFAULT_TURN_TTL_SECONDS = 300
const MAX_TURN_TTL_SECONDS = 3600
const MIN_TURN_TTL_SECONDS = 60
const TURN_URL_PATTERN = /^turns?:[^\s]+$/i
const STUN_URL_PATTERN = /^stuns?:[^\s]+$/i

/**
 * Cloudflare caps a TURN credential at 48 hours. The default matches the
 * Server's usable session lifetime rather than the 5-minute coturn default,
 * because every credential costs one API call.
 */
export const DEFAULT_CLOUDFLARE_TURN_TTL_SECONDS = 86400
export const MAX_CLOUDFLARE_TURN_TTL_SECONDS = 172800
export const MIN_CLOUDFLARE_TURN_TTL_SECONDS = 60

export const CLOUDFLARE_TURN_API_ORIGIN = 'https://rtc.live.cloudflare.com'

function splitUrls(value: string | undefined, pattern: RegExp, name: string): string[] {
  if (value === undefined) return []
  const urls = value.split(',').map(entry => entry.trim()).filter(Boolean)
  for (const url of urls) {
    if (!pattern.test(url)) throw new Error(`Invalid ${name} entry: expected a stun:/stuns: or turn:/turns: URL.`)
  }
  return [...new Set(urls)]
}

function parseTtl(value: string | undefined, min: number, max: number, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback
  const ttl = Number(value)
  if (!Number.isSafeInteger(ttl) || ttl < min || ttl > max) {
    throw new Error(`Invalid ${name}: expected an integer between ${min} and ${max}.`)
  }
  return ttl
}

/**
 * Parse and validate the environment. TURN is enabled only when a complete
 * credential source is present; a partial configuration fails startup so a
 * deployment cannot silently advertise TURN it cannot serve.
 */
export function parseIceConfig(env: Record<string, string | undefined>): IceConfig {
  const stunUrls = splitUrls(env.DSH_SERVER_STUN_URLS, STUN_URL_PATTERN, 'DSH_SERVER_STUN_URLS')
  const turnUrls = splitUrls(env.DSH_SERVER_TURN_URLS, TURN_URL_PATTERN, 'DSH_SERVER_TURN_URLS')
  const secret = env.DSH_SERVER_TURN_SECRET?.trim() || undefined
  const turnUsername = env.DSH_SERVER_TURN_USERNAME?.trim() || undefined
  const turnPassword = env.DSH_SERVER_TURN_PASSWORD?.trim() || undefined
  const staticPair = turnUsername !== undefined && turnPassword !== undefined

  const cloudflareKeyId = env.DSH_SERVER_CLOUDFLARE_TURN_KEY_ID?.trim() || undefined
  const cloudflareToken = env.DSH_SERVER_CLOUDFLARE_TURN_API_TOKEN?.trim() || undefined
  if ((cloudflareKeyId === undefined) !== (cloudflareToken === undefined)) {
    throw new Error('DSH_SERVER_CLOUDFLARE_TURN_KEY_ID and DSH_SERVER_CLOUDFLARE_TURN_API_TOKEN must be configured together.')
  }
  const cloudflare = cloudflareKeyId !== undefined && cloudflareToken !== undefined
    ? {
        keyId: cloudflareKeyId,
        apiToken: cloudflareToken,
        ttlSeconds: parseTtl(
          env.DSH_SERVER_CLOUDFLARE_TURN_TTL_SECONDS,
          MIN_CLOUDFLARE_TURN_TTL_SECONDS,
          MAX_CLOUDFLARE_TURN_TTL_SECONDS,
          DEFAULT_CLOUDFLARE_TURN_TTL_SECONDS,
          'DSH_SERVER_CLOUDFLARE_TURN_TTL_SECONDS',
        ),
      }
    : undefined

  if (cloudflare !== undefined && (secret !== undefined || staticPair || turnUrls.length > 0)) {
    throw new Error('Choose either Cloudflare Realtime TURN (DSH_SERVER_CLOUDFLARE_TURN_*) or a self-hosted TURN endpoint (DSH_SERVER_TURN_*), not both.')
  }
  if (secret !== undefined && (turnUsername !== undefined || turnPassword !== undefined)) {
    throw new Error('Set either DSH_SERVER_TURN_SECRET or DSH_SERVER_TURN_USERNAME + DSH_SERVER_TURN_PASSWORD, not both.')
  }
  if (!staticPair && (turnUsername !== undefined || turnPassword !== undefined)) {
    throw new Error('DSH_SERVER_TURN_USERNAME and DSH_SERVER_TURN_PASSWORD must be configured together.')
  }
  if (turnUrls.length > 0 && secret === undefined && !staticPair) {
    throw new Error('DSH_SERVER_TURN_URLS requires DSH_SERVER_TURN_SECRET or DSH_SERVER_TURN_USERNAME + DSH_SERVER_TURN_PASSWORD.')
  }
  if ((secret !== undefined || staticPair) && turnUrls.length === 0) {
    throw new Error('DSH_SERVER_TURN_URLS is required when TURN credentials are configured.')
  }
  return {
    stunUrls,
    turnUrls,
    turnSecret: secret,
    turnUsername,
    turnPassword,
    turnTtlSeconds: parseTtl(env.DSH_SERVER_TURN_TTL_SECONDS, MIN_TURN_TTL_SECONDS, MAX_TURN_TTL_SECONDS, DEFAULT_TURN_TTL_SECONDS, 'DSH_SERVER_TURN_TTL_SECONDS'),
    cloudflare,
  }
}

/** Minimal `fetch` surface so callers and tests can inject their own. */
export type IceFetcher = (
  input: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>

function parseCloudflareIceServers(raw: string): IceServer[] {
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw new Error('Cloudflare TURN credential response was not JSON.') }
  const list = (parsed as { iceServers?: unknown } | null)?.iceServers
  if (!Array.isArray(list) || list.length === 0) throw new Error('Cloudflare TURN credential response carried no iceServers.')
  const servers: IceServer[] = []
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const urls = Array.isArray(record.urls)
      ? record.urls.filter((url): url is string => typeof url === 'string')
      : typeof record.urls === 'string' ? [record.urls] : []
    if (urls.length === 0) continue
    const server: IceServer = { urls: urls.length === 1 ? urls[0]! : urls }
    if (typeof record.username === 'string' && record.username !== '') server.username = record.username
    if (typeof record.credential === 'string' && record.credential !== '') server.credential = record.credential
    servers.push(server)
  }
  if (servers.length === 0) throw new Error('Cloudflare TURN credential response had no usable iceServers entry.')
  return servers
}

/**
 * Exchange the Cloudflare TURN key for a ready-to-use `iceServers` array.
 *
 * `customIdentifier` is Cloudflare's per-credential usage tag; it is what makes
 * per-device analytics and abuse hunting possible, so it always carries the
 * device id. Cloudflare enforces the tag's length and charset, hence the
 * defensive truncation.
 */
export async function fetchCloudflareIceServers(
  config: CloudflareTurnConfig,
  deviceId: string,
  fetcher: IceFetcher,
): Promise<IceServer[]> {
  const identifier = deviceId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)
  const response = await fetcher(
    `${CLOUDFLARE_TURN_API_ORIGIN}/v1/turn/keys/${encodeURIComponent(config.keyId)}/credentials/generate-ice-servers`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(identifier === '' ? { ttl: config.ttlSeconds } : { ttl: config.ttlSeconds, customIdentifier: identifier }),
    },
  )
  if (!response.ok) throw new Error(`Cloudflare TURN credential request failed with HTTP ${response.status}.`)
  return parseCloudflareIceServers(await response.text())
}

export interface IceMemo {
  servers: IceServer[]
  expiresAt: number
}

export interface BuildIceOptions {
  now?: number
  /** coturn REST credential; required only for the shared-secret provider. */
  hmacSha1Base64?: (secret: string, data: string) => string
  /** Cloudflare provider only. */
  fetchImpl?: IceFetcher
  /**
   * Per-device credential memo. A Cloudflare credential is valid for hours, so
   * reusing it keeps one API call per device instead of one per connection.
   */
  cache?: Map<string, IceMemo>
  storage?: {
    get(key: string): Promise<IceMemo | undefined>
    put(key: string, value: IceMemo): Promise<void>
  }
}

/**
 * Build the ICE server list for one device.
 *
 * coturn: the TURN username is `<expiryUnixSeconds>:<deviceId>` and the
 * credential is `base64(HMAC-SHA1(secret, username))`, matching the coturn
 * REST API; a static pair is passed through as configured.
 *
 * Cloudflare: the list comes back from the API already containing its own STUN
 * and TURN URLs, so any configured STUN URLs are merged in front of it.
 */
export async function buildIceServers(
  config: IceConfig,
  deviceId: string,
  options: BuildIceOptions = {},
): Promise<IceServer[]> {
  const now = options.now ?? Date.now()
  const stunEntry: IceServer | undefined = config.stunUrls.length > 0
    ? { urls: config.stunUrls.length === 1 ? config.stunUrls[0]! : [...config.stunUrls] }
    : undefined

  if (config.cloudflare !== undefined) {
    const memoKey = 'rt:ice:' + deviceId
    let cached = options.cache?.get(deviceId)
    if (cached === undefined && options.storage) {
      cached = await options.storage.get(memoKey)
      if (cached && cached.expiresAt > now) options.cache?.set(deviceId, cached)
    }
    if (cached !== undefined && cached.expiresAt > now) {
      return stunEntry === undefined ? cached.servers : [stunEntry, ...cached.servers]
    }
    const fetcher = options.fetchImpl
    if (fetcher === undefined) throw new Error('Cloudflare TURN is configured but no fetch implementation was provided.')
    const servers = await fetchCloudflareIceServers(config.cloudflare, deviceId, fetcher)
    // Refresh a little before the provider expires the credential so a client
    // never receives one that dies mid-negotiation. Capped at 10s so a 60s TTL
    // still caches once.
    const margin = Math.min(10_000, config.cloudflare.ttlSeconds * 1000 / 10)
    // Publish both first issues and renewals only after durable storage succeeds.
    const memo = { servers, expiresAt: now + config.cloudflare.ttlSeconds * 1000 - margin }
    if (options.storage) await options.storage.put(memoKey, memo)
    options.cache?.set(deviceId, memo)
    return stunEntry === undefined ? servers : [stunEntry, ...servers]
  }

  const servers: IceServer[] = []
  if (stunEntry !== undefined) servers.push(stunEntry)
  if (config.turnUrls.length > 0) {
    if (config.turnSecret !== undefined) {
      const hmac = options.hmacSha1Base64
      if (hmac === undefined) throw new Error('TURN HMAC unavailable')
      const expiresAt = Math.floor((now + config.turnTtlSeconds * 1000) / 1000)
      const username = `${expiresAt}:${deviceId}`
      servers.push({
        urls: config.turnUrls.length === 1 ? config.turnUrls[0]! : [...config.turnUrls],
        username,
        credential: hmac(config.turnSecret, username),
      })
    } else if (config.turnUsername !== undefined && config.turnPassword !== undefined) {
      servers.push({
        urls: config.turnUrls.length === 1 ? config.turnUrls[0]! : [...config.turnUrls],
        username: config.turnUsername,
        credential: config.turnPassword,
      })
    }
  }
  return servers
}

/** True when this configuration can actually serve a TURN path. */
export function isTurnEnabled(config: IceConfig): boolean {
  return config.cloudflare !== undefined || config.turnUrls.length > 0
}
