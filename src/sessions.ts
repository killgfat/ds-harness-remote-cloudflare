import { ApiError } from './store.js'

export const ACCOUNT_SESSION_TTL_MS = 8 * 3600_000
export const MAX_ACCOUNT_SESSIONS = 256
export const ACCOUNT_SESSIONS_KEY = 'account:sessions'

export type AccountSessionRecord = Record<string, number>

export interface AccountSessionsStorage {
  get<T>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
  delete(key: string): Promise<boolean>
}

/**
 * Persisted account login sessions, keyed by the SHA-256 digest of the bearer
 * token. The digest -> expiry map lives in Durable Object storage so a login
 * survives eviction; reads after the first account API call are served from
 * memory, so WebSocket wakes and ordinary frames never touch session storage.
 * Mutations are serialized and only committed locally after the storage write
 * succeeds, so concurrent login/logout requests neither lose updates nor get
 * confirmed before they are durable.
 */
export class AccountSessions {
  private entries = new Map<string, number>()
  private loaded = false
  private loading: Promise<void> | undefined
  private queue: Promise<void> = Promise.resolve()

  constructor(
    private readonly storage: AccountSessionsStorage,
    private readonly now: () => number = Date.now,
  ) {}

  /** Load persisted sessions once, lazily on the first account operation. */
  private ensureLoaded(): Promise<void> {
    if (this.loaded) return Promise.resolve()
    this.loading ??= this.load().then(
      () => { this.loaded = true; this.loading = undefined },
      error => { this.loading = undefined; throw error },
    )
    return this.loading
  }

  private async load(): Promise<void> {
    const raw = await this.storage.get<unknown>(ACCOUNT_SESSIONS_KEY)
    const entries = new Map<string, number>()
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      const now = this.now()
      for (const [digest, expiresAt] of Object.entries(raw as Record<string, unknown>)) {
        if (digest.length === 0) continue
        if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= now) continue
        entries.set(digest, expiresAt)
      }
    }
    this.entries = entries
  }

  /** True when the digest names a live session; expired entries are dropped from memory. */
  async has(digest: string): Promise<boolean> {
    await this.ensureLoaded()
    const expiresAt = this.entries.get(digest)
    if (expiresAt === undefined) return false
    if (expiresAt <= this.now()) {
      this.entries.delete(digest)
      return false
    }
    return true
  }

  /**
   * Create a session with the 8h TTL. Rejects with RATE_LIMITED once 256 live
   * sessions exist, or with the storage error if persistence fails.
   */
  create(digest: string): Promise<number> {
    return this.enqueue(async () => {
      await this.ensureLoaded()
      const now = this.now()
      const next = new Map<string, number>()
      for (const [key, expiresAt] of this.entries) {
        if (expiresAt > now) next.set(key, expiresAt)
      }
      if (next.size >= MAX_ACCOUNT_SESSIONS) throw new ApiError('RATE_LIMITED', 429)
      const expiresAt = now + ACCOUNT_SESSION_TTL_MS
      next.set(digest, expiresAt)
      await this.persist(next)
      this.entries = next
      return expiresAt
    })
  }

  /** Remove a session; resolves only after the deletion is durable. */
  delete(digest: string): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureLoaded()
      if (!this.entries.has(digest)) return
      const next = new Map(this.entries)
      next.delete(digest)
      await this.persist(next)
      this.entries = next
    })
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  private async persist(entries: Map<string, number>): Promise<void> {
    if (entries.size === 0) {
      await this.storage.delete(ACCOUNT_SESSIONS_KEY)
      return
    }
    const record: AccountSessionRecord = {}
    for (const [digest, expiresAt] of entries) record[digest] = expiresAt
    await this.storage.put(ACCOUNT_SESSIONS_KEY, record)
  }
}
