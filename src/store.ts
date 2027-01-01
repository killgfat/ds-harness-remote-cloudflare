import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { accountDeviceDescriptorSchema, type AccountDeviceDescriptor } from './protocol/index.js'
import type { RefreshPolicy } from './config.js'
import { z } from 'zod'

export class ApiError extends Error {
  constructor(readonly code: string, readonly status = 400) { super(code) }
}
export const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
export const secret = (): string => randomBytes(32).toString('base64url')
export const equal = (left: string, right: string): boolean => {
  const a = Buffer.from(hash(left)), b = Buffer.from(hash(right))
  return a.length === b.length && timingSafeEqual(a, b)
}

const tokenSchema = z.object({
  kind: z.enum(['access', 'refresh']), deviceId: z.string(), expires: z.number(), used: z.boolean(),
  startedAt: z.number().int().optional(),
  recovery: z.object({
    refreshExpires: z.number().int().positive().optional(),
    nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/), accessExpires: z.number().int().positive(),
  }).optional(),
})
const savedDeviceSchema = z.object({ descriptor: accountDeviceDescriptorSchema, revoked: z.boolean(), lastSeenAt: z.number() })
export const stateSchema = z.object({
  version: z.literal(1), account: z.string(), salt: z.string(), verifier: z.string(),
  devices: z.record(z.string(), savedDeviceSchema), tokens: z.record(z.string(), tokenSchema),
})
export type StoreState = z.infer<typeof stateSchema>
type SavedDevice = z.infer<typeof savedDeviceSchema>
type SavedToken = z.infer<typeof tokenSchema>
const DAY = 86_400_000
const REFRESH_WINDOW = 30 * DAY
// Legacy records kept the initial 30-day deadline, so recover their grant start.
const grantStart = (record: SavedToken) => record.startedAt ?? record.expires - REFRESH_WINDOW
type IssuedTokens = {
  accessToken: string
  refreshToken: string
  accessTokenExpiresAt: number
  refreshTokenExpiresAt: number
}

/** PBKDF2-SHA256 (WebCrypto): scrypt is not guaranteed inside workerd. */
export async function deriveVerifier(password: string, salt: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: new TextEncoder().encode(salt), iterations: 100_000, hash: 'SHA-256' },
    key, 256,
  )
  return [...new Uint8Array(bits)].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** coturn REST credential: base64(HMAC-SHA1(secret, username)). */
export function turnCredential(secretValue: string, username: string): string {
  return createHmac('sha1', secretValue).update(username).digest('base64')
}

function successor(token: string, nonce: string, deviceId: string) {
  const derive = (kind: string) => createHmac('sha256', token)
    .update(JSON.stringify(['ds-harness-remote/refresh/v1', deviceId, nonce, kind])).digest('base64url')
  return { accessToken: derive('access'), refreshToken: derive('refresh') }
}

/**
 * The gateway uses the synchronous Store API. Each mutation replaces only the
 * changed records, so the queue can retain immutable snapshots without copying
 * every device and token on each write. Callers await flush() before replying.
 */
export class Store {
  onInvalidate: (id: string) => void | Promise<void> = () => {}
  private tail: Promise<void> = Promise.resolve()
  private lastWrite = this.tail

  constructor(
    private readonly state: StoreState,
    readonly account: string,
    private readonly persist: (state: StoreState) => Promise<void>,
    private readonly refreshPolicy: RefreshPolicy = { sliding: false },
  ) {}

  async flush(): Promise<void> {
    const current = this.lastWrite
    try {
      await current
    } catch (error) {
      // Once reported, a failed write must not poison a later read-only
      // recovery of a previously committed refresh response.
      if (current === this.lastWrite) this.lastWrite = this.tail
      throw error
    }
  }

  private save(next: StoreState, invalidate?: string): void {
    const before = { ...this.state }
    Object.assign(this.state, next)
    const write = this.tail.then(async () => {
      try {
        await this.persist(next)
      } catch (error) {
        // Earlier writes have committed. Reject every dependent snapshot by
        // leaving its .then() on the rejected chain. New writes get a fresh tail.
        Object.assign(this.state, before)
        this.tail = Promise.resolve()
        throw error
      }
    })
    this.tail = write
    // Only disconnect the previous socket after the credential change commits.
    this.lastWrite = invalidate === undefined ? write : write.then(() => this.onInvalidate(invalidate))
    // flush() observes the original rejection, even if called in a later turn.
    void this.lastWrite.catch(() => {})
  }

  get(id: string): SavedDevice {
    const d = Object.hasOwn(this.state.devices, id) ? this.state.devices[id] : undefined
    if (!d) throw new ApiError('DEVICE_NOT_FOUND', 404)
    if (d.revoked) throw new ApiError('DEVICE_REVOKED', 403)
    return d
  }
  list(): SavedDevice[] { return Object.values(this.state.devices).filter(d => !d.revoked) }

  register(descriptor: AccountDeviceDescriptor): IssuedTokens {
    const deviceId = descriptor.deviceId
    const old = Object.hasOwn(this.state.devices, deviceId) ? this.state.devices[deviceId] : undefined
    if (old?.revoked) throw new ApiError('DEVICE_REVOKED', 403)
    if (old && (old.descriptor.identityKey !== descriptor.identityKey || old.descriptor.role !== descriptor.role)) throw new ApiError('PEER_IDENTITY_MISMATCH', 409)
    if (!old && Object.keys(this.state.devices).length >= 256) throw new ApiError('RATE_LIMITED', 429)

    const devices = {
      ...this.state.devices,
      [deviceId]: { descriptor, revoked: false, lastSeenAt: old?.lastSeenAt ?? 0 },
    }
    return this.issueTokens({ ...this.state, devices }, deviceId)
  }

  private issueTokens(
    draft: StoreState,
    deviceId: string,
    previous?: { token: string; record: SavedToken },
  ): IssuedTokens {
    const now = Date.now()
    const startedAt = previous ? grantStart(previous.record) : now
    const { sliding, maxLifetimeDays } = this.refreshPolicy
    const deadline = previous && !sliding ? previous.record.expires : now + REFRESH_WINDOW
    const expiresAt = maxLifetimeDays === undefined
      ? deadline
      : Math.min(deadline, startedAt + maxLifetimeDays * DAY)
    if (expiresAt <= now) throw new ApiError('TOKEN_EXPIRED', 401)
    const tokens: Record<string, SavedToken> = {}
    for (const [key, value] of Object.entries(draft.tokens)) {
      if (value.expires <= now) continue
      // Registration replaces all credentials. On refresh only the latest
      // consumed token can still recover its successor after a lost response.
      if (value.deviceId === deviceId && (!previous || (value.kind === 'refresh' && value.used))) continue
      tokens[key] = value
    }
    if (Object.keys(tokens).length + 2 > 16384) throw new ApiError('RATE_LIMITED', 429)
    const accessTokenExpiresAt = now + 60 * 60_000
    const nonce = secret()
    const { accessToken, refreshToken } = previous
      ? successor(previous.token, nonce, deviceId)
      : { accessToken: secret(), refreshToken: secret() }
    if (previous) {
      const previousKey = hash(previous.token)
      tokens[previousKey] = {
        ...previous.record,
        used: true,
        recovery: { nonce, refreshExpires: expiresAt, accessExpires: accessTokenExpiresAt },
      }
    }
    tokens[hash(accessToken)] = { kind: 'access', deviceId, expires: accessTokenExpiresAt, used: false }
    tokens[hash(refreshToken)] = { kind: 'refresh', deviceId, startedAt, expires: expiresAt, used: false }
    this.save({ ...draft, tokens }, previous ? undefined : deviceId)
    return { accessToken, refreshToken, accessTokenExpiresAt, refreshTokenExpiresAt: expiresAt }
  }

  authenticate(token: string): SavedDevice {
    const record = this.state.tokens[hash(token)]
    if (!record || record.kind !== 'access') throw new ApiError('AUTH_INVALID', 401)
    if (record.expires <= Date.now()) throw new ApiError('TOKEN_EXPIRED', 401)
    return this.get(record.deviceId)
  }

  refresh(deviceId: string, token: string): IssuedTokens {
    this.get(deviceId)
    const now = Date.now()
    const record = this.state.tokens[hash(token)]
    if (!record || record.kind !== 'refresh' || record.deviceId !== deviceId) throw new ApiError('AUTH_INVALID', 401)
    if (record.expires <= now) throw new ApiError('TOKEN_EXPIRED', 401)
    if (!record.used) return this.issueTokens(this.state, deviceId, { token, record })
    if (!record.recovery) throw new ApiError('AUTH_INVALID', 401)
    // A lifetime cap can expire the successor before its predecessor. The
    // persisted successor deadline stays authoritative after pruning/eviction.
    const refreshExpires = record.recovery.refreshExpires ?? record.expires
    if (refreshExpires <= now) throw new ApiError('TOKEN_EXPIRED', 401)
    const pair = successor(token, record.recovery.nonce, deviceId)
    const next = this.state.tokens[hash(pair.refreshToken)]
    if (!next || next.kind !== 'refresh' || next.deviceId !== deviceId || next.expires !== refreshExpires || grantStart(next) !== grantStart(record)) throw new ApiError('INTERNAL_ERROR', 503)
    if (next.used) throw new ApiError('AUTH_INVALID', 401)
    const access = this.state.tokens[hash(pair.accessToken)]
    if (access ? access.kind !== 'access' || access.deviceId !== deviceId || access.expires !== record.recovery.accessExpires
      : record.recovery.accessExpires > Date.now()) throw new ApiError('INTERNAL_ERROR', 503)
    return { ...pair, accessTokenExpiresAt: record.recovery.accessExpires, refreshTokenExpiresAt: next.expires }
  }

  revoke(id: string): void {
    const devices = { ...this.state.devices, [id]: { ...this.get(id), revoked: true } }
    const tokens = Object.fromEntries(Object.entries(this.state.tokens).filter(([, token]) => token.deviceId !== id))
    this.save({ ...this.state, devices, tokens }, id)
  }

  rename(id: string, name: string): void {
    const device = this.get(id)
    this.updateDevice(id, { ...device, descriptor: { ...device.descriptor, name } })
  }

  touch(id: string, clientVersion?: string, harnessVersion?: string): void {
    const device = this.get(id)
    const descriptor = { ...device.descriptor }
    if (clientVersion) descriptor.clientVersion = clientVersion.slice(0, 64)
    if (descriptor.role === 'host' && harnessVersion) descriptor.harnessVersion = harnessVersion.slice(0, 64)
    this.updateDevice(id, { ...device, descriptor, lastSeenAt: Date.now() })
  }

  private updateDevice(id: string, device: SavedDevice): void {
    this.save({ ...this.state, devices: { ...this.state.devices, [id]: device } })
  }
}
