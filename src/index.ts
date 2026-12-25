import { DurableObject } from 'cloudflare:workers'
import { z } from 'zod'
import { MAX_DEVICE_NAME_LENGTH, deviceRegistrationRequestSchema, deviceRefreshRequestSchema } from './protocol/index.js'
import { ApiError, Store, deriveVerifier, equal, hash, secret, turnCredential, type StoreState } from './store.js'
import { AccountSessions, ACCOUNT_SESSIONS_KEY, ACCOUNT_SESSION_TTL_MS } from './sessions.js'
import type { LogLevel } from './logger.js'
import { Gateway, type GatewayHost, type SocketLike } from './gateway.js'
import { buildIceServers, isTurnEnabled, parseIceConfig, type IceConfig, type IceMemo, type IceServer } from './ice.js'
import {
  TRANSPORT_ENV_NAME,
  parseTransportAllowlist,
  validateTransportAllowlist,
  type TransportAllowlist,
} from './transports.js'

export interface Env {
  REMOTE: DurableObjectNamespace<RemoteServer>
  DSH_SERVER_ACCOUNT: string
  DSH_SERVER_PASSWORD: string
  DSH_SERVER_PUBLIC_URL?: string
  DSH_SERVER_STUN_URLS?: string
  DSH_SERVER_TURN_URLS?: string
  DSH_SERVER_TURN_SECRET?: string
  DSH_SERVER_TURN_USERNAME?: string
  DSH_SERVER_TURN_PASSWORD?: string
  DSH_SERVER_TURN_TTL_SECONDS?: string
  /** Cloudflare Realtime TURN provider (mutually exclusive with DSH_SERVER_TURN_*). */
  DSH_SERVER_CLOUDFLARE_TURN_KEY_ID?: string
  DSH_SERVER_CLOUDFLARE_TURN_API_TOKEN?: string
  DSH_SERVER_CLOUDFLARE_TURN_TTL_SECONDS?: string
  /**
   * Transport capability allowlist: a comma-separated subset of
   * lan,p2p,turn,relay. Unset keeps the historical behaviour (advertise every
   * transport the deployment can serve).
   *
   * `turn` is what takes the Worker relay data plane out of the picture: with
   * `DSH_SERVER_TRANSPORTS=turn` the Server stops advertising `transport.relay`,
   * and peers therefore have to carry payload through Cloudflare Realtime TURN.
   * `lan,p2p,turn` keeps direct connections working while still disabling relay.
   */
  DSH_SERVER_TRANSPORTS?: string
  /**
   * Cost knobs. All optional; the defaults are tuned for the free plan.
   * Raising the heartbeat interval cuts DO requests linearly but delays
   * dead-peer detection.
   */
  DSH_SERVER_HEARTBEAT_INTERVAL_MS?: string
  DSH_SERVER_HEARTBEAT_DISCONNECT_MS?: string
  DSH_SERVER_SWEEP_INTERVAL_MS?: string
  DSH_SERVER_SWEEP_IDLE_INTERVAL_MS?: string
  /** 'debug' | 'info' | 'warn' | 'error' | 'silent' — default 'warn'. */
  DSH_SERVER_LOG_LEVEL?: string
}

const loginSchema = z.object({ email: z.string().min(1).max(254), password: z.string().min(1).max(1024) }).strict()

/**
 * One Durable Object per deployment holds the whole self-hosted Server state:
 * device registry, bearer tokens, login sessions and every live Control
 * socket. A single instance is required because the gateway routes frames
 * between peers that must share memory; the id is therefore constant.
 */
export class RemoteServer extends DurableObject<Env> {
  private store!: Store
  private gateway!: Gateway
  private sessions!: AccountSessions
  private limits = new Map<string, { count: number; until: number }>()
  private ice!: IceConfig
  /**
   * Per-device memo for Cloudflare-issued TURN credentials: one API call per
   * device per TTL window instead of one per connection negotiation.
   */
  private iceCache = new Map<string, IceMemo>()
  private icePending = new Map<string, Promise<IceServer[]>>()
  private origin: string
  private password: string
  private ready: Promise<void>
  private configError: string | undefined

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.password = env.DSH_SERVER_PASSWORD ?? ''
    this.origin = (env.DSH_SERVER_PUBLIC_URL ?? 'http://localhost').replace(/\/+$/, '')
    this.ready = this.boot()
  }

  private async boot(): Promise<void> {
    const saved = await this.ctx.storage.get<StoreState>('state')
    const account = (this.env.DSH_SERVER_ACCOUNT ?? '').trim()
    // A missing secret must be diagnosable from outside: an opaque "error 1101"
    // from a constructor throw tells the operator nothing. Report it as 503
    // with the exact variable name instead, and keep every request failing
    // closed until it is fixed.
    const problems: string[] = []
    if (!account) problems.push('DSH_SERVER_ACCOUNT is empty (set it in wrangler vars)')
    if (this.password.length < 12) problems.push('DSH_SERVER_PASSWORD is missing or shorter than 12 characters (wrangler secret put DSH_SERVER_PASSWORD)')
    // Transport policy. Parsing is strict on purpose: a typo must not silently
    // drop (or keep) the Worker relay data plane. An unusable value is reported
    // through the same 503 path instead of throwing out of the constructor,
    // which the platform would surface as an opaque error 1101.
    let transports: TransportAllowlist | undefined
    try {
      this.ice = parseIceConfig(this.env as unknown as Record<string, string | undefined>)
      transports = parseTransportAllowlist(this.env.DSH_SERVER_TRANSPORTS)
      if (transports !== undefined) {
        problems.push(...validateTransportAllowlist(transports, { turnEnabled: isTurnEnabled(this.ice) }))
      }
    } catch (error) {
      problems.push(error instanceof Error ? error.message : `${TRANSPORT_ENV_NAME} is invalid`)
    }
    if (problems.length > 0) { this.configError = problems.join('; '); return }
    const salt = saved?.salt ?? secret()
    const verifier = await deriveVerifier(this.password, salt)
    let state: StoreState
    if (!saved || saved.account !== account) {
      state = { version: 1, account, salt, verifier, devices: {}, tokens: {} }
    } else if (!equal(saved.verifier, verifier)) {
      state = { ...saved, verifier, tokens: {} }
    } else {
      state = saved
    }
    // An ordinary wake does not write state or read account sessions. A change
    // to credentials and the invalidation of prior sessions commit together.
    if (state !== saved) {
      await this.ctx.storage.transaction(async txn => {
        await txn.delete(ACCOUNT_SESSIONS_KEY)
        await txn.put('state', state)
      })
    }
    const store = new Store(state, account, snapshot => this.ctx.storage.put('state', snapshot))
    // The gateway drives the Durable Object through this host surface: the
    // Hibernation API for sockets, and DO storage for the state that must
    // outlive an eviction (logical links and their replay counters).
    const host: GatewayHost = {
      acceptWebSocket: ws => this.ctx.acceptWebSocket(ws as unknown as WebSocket),
      getWebSockets: () => this.ctx.getWebSockets() as unknown as SocketLike[],
      storage: {
        get: key => this.ctx.storage.get(key),
        put: (key, value) => this.ctx.storage.put(key, value),
        setAlarm: at => this.ctx.storage.setAlarm(at),
        getAlarm: () => this.ctx.storage.getAlarm(),
      },
    }
    const gateway = new Gateway(store, this.origin, host, {
      turnEnabled: isTurnEnabled(this.ice),
      // Parsed once in boot(): undefined means "advertise everything", which is
      // exactly the behaviour before DSH_SERVER_TRANSPORTS existed.
      transports,
      // Default to 'warn': every info line is one Workers Log event, and the
      // connection lifecycle alone would emit two (connect + disconnect) per
      // session. Set DSH_SERVER_LOG_LEVEL=info when actually debugging.
      logLevel: (this.env.DSH_SERVER_LOG_LEVEL as LogLevel | undefined) ?? 'warn',
      // Read here rather than in the constructor so a redeploy changes cost
      // behaviour without touching source.
      heartbeatIntervalMs: intOrUndefined(this.env.DSH_SERVER_HEARTBEAT_INTERVAL_MS),
      heartbeatDisconnectMs: intOrUndefined(this.env.DSH_SERVER_HEARTBEAT_DISCONNECT_MS),
      sweepIntervalMs: intOrUndefined(this.env.DSH_SERVER_SWEEP_INTERVAL_MS),
      sweepIdleIntervalMs: intOrUndefined(this.env.DSH_SERVER_SWEEP_IDLE_INTERVAL_MS),
    })
    this.store = store
    this.gateway = gateway
    this.sessions = new AccountSessions(this.ctx.storage)
  }

  // ---------------------------------------------------------------------------
  // Hibernation API entry points. The platform delivers these events; each one
  // may run in a freshly constructed instance, so the gateway rebuilds its view
  // from socket attachments and DO storage first.
  // ---------------------------------------------------------------------------

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.ready
    if (this.configError !== undefined) return
    await this.gateway.onMessage(ws as unknown as SocketLike, message)
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    await this.ready
    if (this.configError !== undefined) return
    await this.gateway.onClose(ws as unknown as SocketLike, code, reason)
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    await this.ready
    if (this.configError !== undefined) return
    await this.gateway.onError(ws as unknown as SocketLike, error)
  }

  async alarm(): Promise<void> {
    await this.ready
    if (this.configError !== undefined) return
    await this.gateway.onAlarm()
  }

  private rate(key: string, max: number): void {
    for (const [k, v] of this.limits) if (v.until < Date.now()) this.limits.delete(k)
    let entry = this.limits.get(key)
    if (!entry) {
      if (this.limits.size >= 4096) throw new ApiError('RATE_LIMITED', 429)
      entry = { count: 0, until: Date.now() + 60_000 }
      this.limits.set(key, entry)
    }
    if (++entry.count > max) throw new ApiError('RATE_LIMITED', 429)
  }

  private token(req: Request): string {
    const authorization = req.headers.get('authorization')
    if (authorization) return authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
    const cookie = req.headers.get('cookie') ?? ''
    return /(?:^|;\s*)dsh_session=([A-Za-z0-9_-]+)/.exec(cookie)?.[1] ?? ''
  }

  private async accountAuth(req: Request): Promise<void> {
    const key = hash(this.token(req))
    if (!(await this.sessions.has(key))) throw new ApiError('ACCOUNT_AUTH_REQUIRED', 401)
  }

  private deviceAuth(req: Request) {
    const authorization = req.headers.get('authorization')
    if (!authorization?.startsWith('Bearer ')) throw new ApiError('AUTH_REQUIRED', 401)
    return this.store.authenticate(authorization.slice(7))
  }

  private descriptor(d: ReturnType<Store['get']>) {
    const attentionDigest = this.gateway.attentionDigest(d.descriptor.deviceId)
    return {
      ...d.descriptor,
      membershipId: 'account:' + hash(this.store.account).slice(0, 16),
      online: this.gateway.peers.has(d.descriptor.deviceId),
      lastSeenAt: d.lastSeenAt,
      ...(attentionDigest !== undefined ? { attentionDigest } : {}),
    }
  }

  private cookie(value: string, age: number): string {
    const secure = this.origin.startsWith('https://') ? '; Secure' : ''
    return 'dsh_session=' + value + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + age + secure
  }

  // Negotiations for the same device may overlap while the provider is responding.
  private async iceForDevice(deviceId: string): Promise<IceServer[]> {
    const pending = this.icePending.get(deviceId)
    if (pending) return pending
    const request = buildIceServers(this.ice, deviceId, {
      hmacSha1Base64: turnCredential,
      fetchImpl: (input, init) => fetch(input, init),
      cache: this.iceCache,
      storage: this.ctx.storage,
    })
    this.icePending.set(deviceId, request)
    try { return await request }
    finally { this.icePending.delete(deviceId) }
  }

  /**
   * Reported carrier for the legacy `transport` field: `relay` only when the
   * Worker data plane is the last one left, i.e. no TURN deployment is
   * configured and the allowlist did not switch `relay` off.
   */
  private transportMode(): 'relay' | 'webrtc' {
    return this.gateway.relayEnabled && !isTurnEnabled(this.ice) ? 'relay' : 'webrtc'
  }

  async fetch(req: Request): Promise<Response> {
    await this.ready
    if (this.configError !== undefined) {
      return json(503, {
        error: { code: 'SERVER_MISCONFIGURED', message: this.configError, requestId: crypto.randomUUID(), retryable: false },
      })
    }
    // Rebuild the gateway's peer/link view from socket attachments and DO
    // storage before any handler reads it. Without this, an object that woke up
    // for an API call would report every device as offline. The gate is
    // idempotent: after the first call it is a single boolean check.
    await this.gateway.ensureLoaded()
    const url = new URL(req.url)
    const path = url.pathname
    const method = req.method
    try {
      const origin = req.headers.get('origin')
      if (origin && origin !== this.origin) throw new ApiError('AUTH_INVALID', 403)
      if (req.headers.get('sec-fetch-site') === 'cross-site') throw new ApiError('AUTH_INVALID', 403)

      // Any WebSocket upgrade is evaluated by the gateway policy, so a wrong
      // path answers 403 exactly like the Node server did.
      if (path === '/ws/v1/connect' || req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        const rejected = this.gateway.rejectUpgrade(path, origin ?? undefined)
        if (rejected) return new Response('Forbidden', { status: 403 })
        const pair = new WebSocketPair()
        const client = pair[0]
        const server = pair[1]
        // `acceptSocket` calls ctx.acceptWebSocket, which is what lets the object
        // hibernate while the connection stays open. Never call server.accept()
        // directly here: that would pin the object in memory and bill duration 24/7.
        this.gateway.acceptSocket(server as unknown as SocketLike)
        return new Response(null, { status: 101, webSocket: client })
      }

      // Kept for直接打到 DO 的内部调用（测试与运维）；正常流量由 Worker 入口层
      // 直接应答，不会走到这里，因此不会产生 DO 请求。
      if (method === 'GET' && (path === '/health' || path === '/healthz' || path === '/ready')) {
        return json(200, { status: 'ok', transport: this.transportMode() })
      }

      const clientIp = req.headers.get('cf-connecting-ip') ?? 'unknown'
      this.rate('api:' + clientIp, 240)

      if (method === 'POST' && path === '/api/v1/auth/login') {
        this.rate('login:' + clientIp, 20)
        const credentials = loginSchema.parse(await body(req))
        if (!equal(credentials.email.trim(), this.store.account) || !equal(credentials.password, this.password)) throw new ApiError('AUTH_INVALID', 401)
        const value = secret()
        const expiresAt = await this.sessions.create(hash(value))
        const res = json(200, { account: this.store.account, profile: { displayName: this.store.account }, isAdmin: false, token: value, expiresAt })
        res.headers.set('Set-Cookie', this.cookie(value, ACCOUNT_SESSION_TTL_MS / 1000))
        return res
      }
      if (method === 'GET' && path === '/api/v1/auth/me') {
        await this.accountAuth(req)
        return json(200, { account: this.store.account, profile: { displayName: this.store.account }, isAdmin: false })
      }
      if (method === 'POST' && path === '/api/v1/auth/logout') {
        await this.sessions.delete(hash(this.token(req)))
        const res = json(200, { status: 'ok' })
        res.headers.set('Set-Cookie', this.cookie('', 0))
        return res
      }
      if (method === 'GET' && path === '/api/v1/account/devices') {
        await this.accountAuth(req)
        return json(200, { items: this.store.list().map(d => this.descriptor(d)), serverUrl: this.origin, transport: this.transportMode() })
      }
      // Device management by the account holder (or, for PATCH only, by any
      // client device holding a device token): rename and revoke a registered
      // host. Semantics mirror apps/server/src/server.ts, including the rule
      // that only hosts may be renamed this way.
      const accountDevice = /^\/api\/v1\/account\/devices\/([^/]+)$/.exec(path)
      if (method === 'PATCH' && accountDevice) {
        const targetId = accountDevice[1]!
        const authorizePatch = async () => {
          if (!(await this.sessions.has(hash(this.token(req))))) {
            const source = this.deviceAuth(req)
            if (source.descriptor.role !== 'client') throw new ApiError('MEMBERSHIP_REQUIRED', 403)
          }
          // Every device in this store belongs to the configured account, so the
          // only remaining check is that the target is a host.
          if (this.store.get(targetId).descriptor.role !== 'host') throw new ApiError('MEMBERSHIP_REQUIRED', 403)
        }
        await authorizePatch()
        const { name } = z.object({ name: z.string().trim().min(1)
          .refine(value => new TextEncoder().encode(value).length <= MAX_DEVICE_NAME_LENGTH) }).parse(await body(req))
        this.store.rename(targetId, name)
        await this.store.flush()
        return json(200, { name })
      }
      if (method === 'DELETE' && accountDevice) {
        await this.accountAuth(req)
        this.store.revoke(accountDevice[1]!)
        await this.store.flush()
        return json(200, { status: 'revoked' })
      }
      if (method === 'POST' && (path === '/api/v1/devices/register' || path === '/api/v1/devices/register-owned-role')) {
        const source = path.endsWith('register-owned-role') ? this.deviceAuth(req) : undefined
        if (!source) await this.accountAuth(req)
        const { device } = deviceRegistrationRequestSchema.parse(await body(req))
        if (source && (source.descriptor.deviceId === device.deviceId || source.descriptor.role === device.role)) throw new ApiError('INVALID_MESSAGE', 409)
        const tokens = this.store.register(device)
        await this.store.flush()
        return json(200, tokens)
      }
      if (method === 'POST' && path === '/api/v1/auth/refresh') {
        const data = deviceRefreshRequestSchema.parse(await body(req))
        const tokens = this.store.refresh(data.deviceId, data.refreshToken)
        await this.store.flush()
        return json(200, tokens)
      }
      if (method === 'DELETE' && path === '/api/v1/devices/self') {
        this.store.revoke(this.deviceAuth(req).descriptor.deviceId)
        await this.store.flush()
        return json(200, { status: 'revoked' })
      }
      if (method === 'GET' && path === '/api/v1/me') return json(200, this.descriptor(this.deviceAuth(req)))
      if (method === 'GET' && path === '/api/v1/turn/credentials') {
        const source = this.deviceAuth(req)
        const connectionId = url.searchParams.get('connection_id') ?? ''
        if (!connectionId || connectionId.length > 128) throw new ApiError('INVALID_MESSAGE')
        if (!(await this.gateway.authorizeIce(source.descriptor.deviceId, connectionId))) throw new ApiError('CONNECTION_NOT_FOUND', 404)
        const iceServers = await this.iceForDevice(source.descriptor.deviceId)
        return json(200, { iceServers })
      }
      if (method === 'GET' && path === '/api/v1/devices') {
        const source = this.deviceAuth(req)
        if (source.descriptor.role !== 'client') throw new ApiError('MEMBERSHIP_REQUIRED', 403)
        const items = this.store.list().filter(d => d.descriptor.role === 'host').map(d => {
          const { identityKey: _key, ...item } = this.descriptor(d)
          return item
        })
        return json(200, { items, nextCursor: null })
      }
      const rename = /^\/api\/v1\/devices\/([^/]+)\/name$/.exec(path)
      if (method === 'POST' && rename) {
        await this.accountAuth(req)
        const { name } = z.object({ name: z.string().trim().min(1).max(80) }).parse(await body(req))
        this.store.rename(rename[1]!, name)
        await this.store.flush()
        return json(200, this.descriptor(this.store.get(rename[1]!)))
      }
      const match = /^\/api\/v1\/devices\/([^/]+)(\/presence)?$/.exec(path)
      if (method === 'GET' && match) {
        const source = this.deviceAuth(req), target = this.store.get(match[1]!)
        if (source.descriptor.role === target.descriptor.role) throw new ApiError('MEMBERSHIP_REQUIRED', 403)
        const d = this.descriptor(target)
        return json(200, match[2]
          ? {
              deviceId: d.deviceId,
              online: d.online,
              lastSeenAt: d.lastSeenAt,
              ...(d.attentionDigest !== undefined ? { attentionDigest: d.attentionDigest } : {}),
            }
          : d)
      }
      throw new ApiError('METHOD_NOT_FOUND', 404)
    } catch (error) {
      // An early 401/403/404 is thrown before body(req) reads the request. A
      // workerd request stream left unread after the response is sent logs an
      // uncaught exception, so drain it before answering.
      if (!req.bodyUsed && req.body) await req.body.pipeTo(new WritableStream()).catch(() => {})
      const e = error instanceof ApiError ? error : error instanceof z.ZodError ? new ApiError('INVALID_MESSAGE') : new ApiError('INTERNAL_ERROR', 500)
      const res = json(e.status, { error: { code: e.code, message: e.code, requestId: crypto.randomUUID(), retryable: e.status === 429 || e.status >= 500 } })
      if (e.status === 429) res.headers.set('Retry-After', '60')
      return res
    }
  }
}

/** Parse an optional positive integer binding; bad values fall back to defaults. */
function intOrUndefined(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

async function body(req: Request): Promise<unknown> {
  const type = req.headers.get('content-type')?.toLowerCase() ?? ''
  if (!type.startsWith('application/json')) throw new ApiError('INVALID_MESSAGE', 415)
  const text = await req.text()
  if (new TextEncoder().encode(text).length > 16384) throw new ApiError('FRAME_TOO_LARGE', 413)
  try { return JSON.parse(text) } catch { throw new ApiError('INVALID_MESSAGE') }
}

function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  })
}

/**
 * Edge layer. Anything answerable without Durable Object state is answered here
 * so it never wakes the object: every wake-up is a billed request even when the
 * body is a four-byte health check.
 *
 * Currently that means:
 * - `GET /health|/healthz|/ready` -> constant body, no DO involvement
 * - everything else -> forwarded to the single DO instance
 *
 * Health checks are the main beneficiary: uptime monitors and load balancers hit
 * them every few seconds, and each hit would otherwise be one DO request.
 */
const HEALTH_PATHS = new Set(['/health', '/healthz', '/ready'])

const WS_PATH = '/ws/v1/connect'

/**
 * Endpoints that are legitimately callable without any credential. Everything
 * else under /api/ needs one, so a request with neither a bearer token nor a
 * session cookie can be refused without waking the Durable Object.
 */
const PUBLIC_API_PATHS = new Set([
  '/api/v1/auth/login',
  '/api/v1/auth/refresh',
  '/api/v1/devices/register',
])

/** True when the request carries no bearer token and no session cookie. */
function hasNoCredential(req: Request): boolean {
  if (req.headers.get('authorization')) return false
  return !/(?:^|;\s*)dsh_session=[A-Za-z0-9_-]+/.test(req.headers.get('cookie') ?? '')
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)

    if (req.method === 'GET' && HEALTH_PATHS.has(url.pathname)) {
      return new Response(JSON.stringify({ status: 'ok' }), {
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })
    }

    // Reject a WebSocket upgrade on the wrong path at the edge. The check is a
    // string comparison against a constant, so waking the Durable Object just to
    // answer 403 would waste one request per probe — and a publicly reachable
    // hostname gets scanned constantly.
    if (req.headers.get('upgrade')?.toLowerCase() === 'websocket' && url.pathname !== WS_PATH) {
      return new Response('Forbidden', { status: 403 })
    }

    // Unauthenticated API calls can never succeed (the session map lives inside
    // the DO, so only an obviously-absent credential can be judged here).
    // Answering 401 at the edge keeps scanner traffic off the DO bill.
    if (url.pathname.startsWith('/api/') && !PUBLIC_API_PATHS.has(url.pathname) && hasNoCredential(req)) {
      return new Response(JSON.stringify({
        error: { code: 'AUTH_REQUIRED', message: 'AUTH_REQUIRED', retryable: false },
      }), { status: 401, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
    }

    const id = env.REMOTE.idFromName('self-hosted-single-account')
    return env.REMOTE.get(id).fetch(req)
  },
}
