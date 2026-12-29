import { randomUUID } from 'node:crypto'
import {
  ATTENTION_SIGNAL_CAPABILITY,
  createControlFrame,
  decodeControlFrame,
  hostAttentionSignalPayloadSchema,
  MAX_CONTROL_FRAME_BYTES,
  MAX_RELAY_FRAME_BYTES,
  SERVER_SHUTDOWN_CLOSE_CODE,
  SERVER_SHUTDOWN_CLOSE_REASON,
  type AttentionDigest,
  type ControlFrame,
  type HelloPayload,
  type ConnectRequestPayload,
  type SecureHandshakePayload,
  type RelayPayload,
  type TransportSelectedPayload,
  selectedTransports,
} from './protocol/index.js'
import { ApiError, Store } from './store.js'
import { Logger, type LogLevel } from './logger.js'
import { normalizeGatewayOptions, normalizeMaxFramesPerSec, parseMaxUploadBytes, type GatewayTimingOptions } from './config.js'

/** Transport capabilities the Server can advertise, in advertise order. */
const SUPPORTED_TRANSPORTS = ['transport.lan', 'transport.p2p', 'transport.turn', 'transport.relay'] as const
type TransportName = (typeof selectedTransports)[number]

/**
 * The gateway runs on Cloudflare's WebSocket **Hibernation** API. That single
 * choice lets the object sleep while idle sockets remain open.
 *
 * Consequences that shape every line below:
 *
 * - No `setTimeout`/`setInterval`. Any code that used a timer now computes a
 *   deadline and lets the Durable Object alarm wake it (alarms are billed as one
 *   request, not as resident duration).
 * - Per-socket identity, handshake deadline and liveness live in the socket's
 *   serialized attachment, because all in-memory fields are gone after the
 *   object is evicted while sockets stay connected.
 * - Logical connections (links) and their replay counters are persisted in
 *   Durable Object storage, since a relay frame can wake the object and must
 *   still find the link it belongs to.
 */
export interface SocketLike {
  readonly readyState: number
  readonly bufferedAmount: number
  send(data: string): void
  close(code?: number, reason?: string): void
  terminate?(): void
  serializeAttachment?(value: unknown): void
  deserializeAttachment?(): unknown
}
export const WS_OPEN = 1
export const WS_CLOSED = 3

/** Everything the gateway needs from the Durable Object, injected for testability. */
export interface GatewayHost {
  /** Hibernation accept: the platform keeps the socket alive across evictions. */
  acceptWebSocket(ws: SocketLike): void
  getWebSockets(): SocketLike[]
  storage: {
    get<T>(key: string): Promise<T | undefined>
    put(key: string, value: unknown): Promise<void>
    setAlarm(at: number): Promise<void>
    getAlarm(): Promise<number | null>
  }
}

export interface GatewayOptions extends GatewayTimingOptions {
  maxFramesPerSec?: number
  logLevel?: LogLevel
  logger?: Logger
  /** Advertise `transport.turn` (and accept TURN credential requests). */
  turnEnabled?: boolean
  /** Allow WebRTC transports on the main Control connection (default true). */
  webrtcEnabled?: boolean
  /** Optional TURN/Relay file-transfer limit handed to the Host per connection. */
  maxUploadBytes?: number
  /**
   * Sweep cadence while at least one socket is connected. The alarm also fires
   * earlier when a socket's own deadline is sooner, so this is only an upper
   * bound (default 60 s).
   */
  sweepIntervalMs?: number
  /**
   * Retry delay when an empty room still has a pending routing write.
   */
  sweepIdleIntervalMs?: number
  /** Called when an online Host updates its accepted `AttentionDigest`. */
  onAttentionSignal?: (hostId: string, hostName: string, digest: AttentionDigest) => void
  /** Called when a Host disconnects, is replaced, or is invalidated. */
  onAttentionClear?: (hostId: string) => void
}

interface PeerMeta {
  peerId: string
  role: 'host' | 'client'
  capabilities: string[]
  version: string
  connectedAt: number
  lastSeen: number
  lastPong: number
  nonce?: string
  /** Last time this meta was mirrored into the attachment; rate-limits writes. */
  mirroredAt?: number
  /**
   * Last keepalive ping we sent. Persisted in the attachment so the alarm
   * schedule does not lose it across an eviction.
   */
  pingedAt?: number
  /**
   * Latest accepted `host.attention.signal` state, stored in the attachment so
   * it survives a Durable Object eviction. `attentionStates` is only the awake
   * projection rebuilt from here by ensureLoaded().
   */
  attention?: HostAttentionState
}

type Link = {
  id: string
  host: string
  client: string
  stage: 'pending' | 'accepted' | 'handshake' | 'ready'
  created: number
  /** Highest relay counter seen per device id; replay protection across evictions. */
  counters: Map<string, number>
  preferredTransports: TransportName[]
  iceCandidates: number
}

/** Wire form of Link: a Map is not structured-clone friendly in older runtimes. */
type StoredLink = Omit<Link, 'counters'> & { counters: [string, number][] }
type DroppedLink = { connectionId: string; host: string; client: string; expiresAt: number; droppedFrames: number }
/** Raw stored shape: older deployments wrote tombstones without connectionId. */
type StoredDroppedLink = {
  connectionId?: unknown
  host?: unknown
  client?: unknown
  expiresAt?: unknown
  droppedFrames?: unknown
}

/**
 * Per-host `host.attention.signal` state: latest accepted digest, the highest
 * revision seen (monotonic), and the silent token bucket that throttles the
 * downstream fan-out. Mirrors upstream's HostAttentionState.
 */
type HostAttentionState = { digest?: AttentionDigest; lastRevision: number; tokens: number; lastRefillAt: number }

/** Keep tombstones long enough for late in-flight frames to drain without CONNECTION_NOT_FOUND storms. */
const DROPPED_LINK_TTL_MS = 300_000
const MAX_DROPPED_LINKS_PER_HOST = 64
const MAX_DROPPED_LINKS = 16_384

/** Per-host silent token-bucket throttle for `host.attention.signal` (never disconnects Host). */
const ATTENTION_SIGNAL_BURST = 5
const ATTENTION_SIGNAL_REFILL_PER_SEC = 1

/** Protocol v1 default: at most 256 ICE candidates per logical connection. */
export const MAX_ICE_CANDIDATES_PER_CONNECTION = 256
/** Mirrors docs/protocol.md: Clients use max(server, local) and default to 12 s. */
const WEBRTC_FALLBACK_TIMEOUT_MS = 12_000
/** Shorter fallback budget when only direct LAN/P2P paths are available without TURN. */
const DIRECT_ONLY_WEBRTC_FALLBACK_TIMEOUT_MS = 3_000

/**
 * Routing state lives under one key on purpose: every wake-up reads it, and
 * each separate key would be another billed row read. Links and tombstones are
 * small and always written together, so they share a document.
 */
const ROUTING_KEY = 'rt:routing'

interface StoredRouting {
  links?: StoredLink[]
  dropped?: StoredDroppedLink[]
}

const DEFAULT_SWEEP_INTERVAL_MS = 60_000
const DEFAULT_SWEEP_IDLE_INTERVAL_MS = 300_000
/**
 * Cloudflare's edge recycles proxied connections that carry no data for roughly
 * 100 seconds, surfacing to clients as an abnormal close (1006). Whatever the
 * configured heartbeat is, a peer that has been silent this long must be pinged
 * so a genuinely idle tunnel is not killed by the edge before we notice.
 */
const FORCE_PING_AFTER_MS = 75_000
/** Never arm the alarm closer than this: a burst of mutations must not become a wake storm. */
const MIN_ALARM_DELAY_MS = 1_000
/** Debounce for "state changed, please persist" before the alarm does the write. */
const DIRTY_DELAY_MS = 2_000
/**
 * Minimum gap between `getAlarm()` probes. Each probe is a storage read, and a
 * relay tunnel can emit thousands of frames a minute; probing once a minute
 * keeps the write path cheap without letting the alarm drift far.
 */
const ALARM_PROBE_INTERVAL_MS = 60_000

function modernHost(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:\+.*)?$/.exec(version)
  if (!match) return false
  const [major, minor, patch] = match.slice(1).map(Number)
  return major! > 0 || (minor! > 2 || (minor === 2 && patch! >= 15))
}

const SAFE_TEXT = /^[A-Za-z0-9_.:-]+$/
const SAFE_PATH = /^[A-Za-z0-9/._~-]*$/
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9]{0,31}$/
const SAFE_ERROR_CODE = /^[A-Z0-9_]{1,32}$/

/** Diagnostics must never echo client-supplied text verbatim. */
function safeText(value: unknown, max = 64): string | undefined {
  return typeof value === 'string' && SAFE_TEXT.test(value) ? value.slice(0, max) : undefined
}

/** Parse the upgrade request path, dropping the query string (it may carry a token). */
function requestPath(rawUrl: string | undefined): string {
  if (typeof rawUrl !== 'string' || rawUrl === '') return ''
  const end = rawUrl.search(/[?#]/)
  const path = end === -1 ? rawUrl : rawUrl.slice(0, end)
  return SAFE_PATH.test(path) ? path.slice(0, 64) : '<invalid>'
}

function errorName(error: unknown): string {
  try {
    const name = error instanceof Error ? error.name : undefined
    return typeof name === 'string' && SAFE_ERROR_NAME.test(name) ? name : 'Error'
  } catch {
    return 'Error'
  }
}

function errorCode(error: unknown): string | undefined {
  try {
    const code = (error as { code?: unknown } | null | undefined)?.code
    return typeof code === 'string' && SAFE_ERROR_CODE.test(code) ? code : undefined
  } catch {
    return undefined
  }
}

export class Gateway {
  /** Rebuilt from the live sockets' attachments on every activation. */
  readonly peers = new Map<string, Peer>()
  private links = new Map<string, Link>()
  private droppedLinks = new Map<string, DroppedLink>()
  /**
   * Awake projection of `PeerMeta.attention`; rebuilt from socket attachments by
   * ensureLoaded() after an eviction. The attachment is the durable copy.
   */
  private attentionStates = new Map<string, HostAttentionState>()
  private loaded = false
  private dirty = false
  private persistChain: Promise<void> = Promise.resolve()
  private lastAlarmProbe = 0
  private closed = false
  readonly turnEnabled: boolean
  /** False when `DSH_SERVER_WEBRTC_ENABLED=0` (Relay-only for `/ws/v1/connect`). */
  readonly webrtcEnabled: boolean
  private readonly maxUploadBytes: number | undefined
  readonly helloTimeoutMs: number
  readonly heartbeatIntervalMs: number
  readonly heartbeatDisconnectMs: number
  /**
   * Effective keepalive cadence: the configured heartbeat, capped so an idle
   * tunnel is refreshed before the edge recycles it.
   */
  readonly pingIntervalMs: number
  readonly sweepIntervalMs: number
  readonly sweepIdleIntervalMs: number
  readonly maxFramesPerSec: number
  readonly logger: Logger
  private readonly onAttentionSignal?: (hostId: string, hostName: string, digest: AttentionDigest) => void
  private readonly onAttentionClear?: (hostId: string) => void

  constructor(
    private store: Store,
    readonly origin: string,
    private readonly host: GatewayHost,
    options: GatewayOptions = {},
  ) {
    const timing = normalizeGatewayOptions(options)
    this.helloTimeoutMs = timing.helloTimeoutMs
    this.heartbeatIntervalMs = timing.heartbeatIntervalMs
    this.heartbeatDisconnectMs = timing.heartbeatDisconnectMs
    this.pingIntervalMs = Math.min(this.heartbeatIntervalMs, FORCE_PING_AFTER_MS)
    this.sweepIntervalMs = positiveInt(options.sweepIntervalMs, DEFAULT_SWEEP_INTERVAL_MS)
    this.sweepIdleIntervalMs = positiveInt(options.sweepIdleIntervalMs, DEFAULT_SWEEP_IDLE_INTERVAL_MS)
    this.maxFramesPerSec = normalizeMaxFramesPerSec(options.maxFramesPerSec)
    this.logger = options.logger ?? new Logger('gateway', options.logLevel ?? 'info')
    this.turnEnabled = options.turnEnabled === true
    this.webrtcEnabled = options.webrtcEnabled !== false
    this.maxUploadBytes = parseMaxUploadBytes(options.maxUploadBytes)
    this.onAttentionSignal = options.onAttentionSignal
    this.onAttentionClear = options.onAttentionClear
    store.onInvalidate = id => this.disconnect(id, 'AUTH_INVALID')
  }

  /**
   * Rebuild in-memory routing state after an eviction.
   *
   * Sockets are the source of truth for peers (their attachments survived), and
   * links come back from storage. Anything whose socket is gone is dropped, so a
   * peer that disconnected while the object was asleep cannot linger as a ghost.
   */
  async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    const sockets = this.host.getWebSockets()
    const alive = new Set<string>()
    for (const ws of sockets) {
      const meta = loadMeta(ws)
      if (meta === undefined || meta.peerId === '') continue
      alive.add(meta.peerId)
      this.peers.set(meta.peerId, { ws, ...meta, id: meta.peerId })
      if (meta.attention !== undefined) this.attentionStates.set(meta.peerId, meta.attention)
    }
    const stored = (await this.host.storage.get<StoredRouting>(ROUTING_KEY)) ?? {}
    const now = Date.now()
    for (const entry of Array.isArray(stored.dropped) ? stored.dropped : []) {
      if (entry === null || typeof entry !== 'object') continue
      if (typeof entry.host !== 'string' || typeof entry.client !== 'string') continue
      if (typeof entry.expiresAt !== 'number' || entry.expiresAt <= now) continue
      // Legacy tombstones lack an id and cannot match any incoming frame.
      const connectionId = entry.connectionId
      if (typeof connectionId !== 'string' || connectionId === '') continue
      const droppedFrames = typeof entry.droppedFrames === 'number' && Number.isFinite(entry.droppedFrames)
        ? entry.droppedFrames
        : 0
      this.droppedLinks.set(connectionId, {
        connectionId,
        host: entry.host,
        client: entry.client,
        expiresAt: entry.expiresAt,
        droppedFrames,
      })
    }
    for (const link of Array.isArray(stored.links) ? stored.links : []) {
      if (link === null || typeof link !== 'object') continue
      if (typeof link.id !== 'string' || typeof link.host !== 'string' || typeof link.client !== 'string') continue
      // A link whose endpoints are no longer connected cannot route anything.
      // A tombstone also wins: a link dropped just before eviction must not be
      // resurrected by a stale persisted copy.
      if (!alive.has(link.host) || !alive.has(link.client)) continue
      if (this.droppedLinks.has(link.id)) continue
      const counters = (Array.isArray(link.counters) ? link.counters : []).filter(
        (pair): pair is [string, number] => Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'number',
      )
      this.links.set(link.id, { ...link, counters: new Map(counters) })
    }
    this.loaded = true
  }

  // -------------------------------------------------------------------------
  // Socket lifecycle
  // -------------------------------------------------------------------------

  /**
   * Adopt a freshly upgraded socket. With the Hibernation API the platform owns
   * the connection from here on: it delivers messages and close events, and the
   * object may be evicted in between.
   */
  acceptSocket(ws: SocketLike): void {
    const now = Date.now()
    const meta: PeerMeta = {
      peerId: '',
      role: 'client',
      capabilities: [],
      version: '',
      connectedAt: now,
      lastSeen: now,
      lastPong: now,
    }
    saveMeta(ws, meta)
    this.host.acceptWebSocket(ws)
    this.logger.debug('ws_connection_accepted', { clientCount: this.host.getWebSockets().length })
    // A brand-new socket must get an alarm even if one was probed moments ago:
    // otherwise a handshake timeout could be missed by up to a full probe window.
    void this.armAlarm(true)
  }

  /** True when this socket has not completed `hello` yet. */
  private isPreHandshake(meta: PeerMeta): boolean {
    return meta.peerId === ''
  }

  async onClose(ws: SocketLike, code: number, reason: string): Promise<void> {
    await this.ensureLoaded()
    const meta = loadMeta(ws)
    this.logger.info('ws_connection_closed', {
      ...(meta?.peerId ? { peerId: safeText(meta.peerId), role: meta.role } : {}),
      code,
      // The close reason is arbitrary client text: report only its presence.
      hasReason: typeof reason === 'string' && reason.length > 0,
    })
    if (meta?.peerId) {
      const peer = this.peers.get(meta.peerId)
      if (peer !== undefined && peer.ws === ws) await this.disconnect(meta.peerId, 'CONNECTION_FAILED')
    }
  }

  async onError(ws: SocketLike, error: unknown): Promise<void> {
    await this.ensureLoaded()
    // Error messages can embed payload fragments: log the class and errno only.
    this.logger.warn('ws_socket_error', {
      peerId: safeText(loadMeta(ws)?.peerId),
      errorName: errorName(error),
      errorCode: errorCode(error),
    })
  }

  // -------------------------------------------------------------------------
  // Message handling
  // -------------------------------------------------------------------------

  async onMessage(ws: SocketLike, data: unknown): Promise<void> {
    await this.ensureLoaded()
    if (ws.readyState !== WS_OPEN) return
    const meta = loadMeta(ws)
    if (meta === undefined) return
    const now = Date.now()

    let frame: ControlFrame | undefined
    try {
      if (typeof data !== 'string') throw new ApiError('INVALID_MESSAGE')
      const envelope = JSON.parse(data) as { v?: unknown }
      if (envelope && envelope.v !== 1) throw new ApiError('UNSUPPORTED_VERSION')
      frame = decodeControlFrame(data)

      if (this.isPreHandshake(meta)) {
        if (now - meta.connectedAt > this.helloTimeoutMs) throw new ApiError('HELLO_TIMEOUT')
        if (frame.type !== 'hello') throw new ApiError('AUTH_REQUIRED')
        await this.completeHello(ws, meta, frame.payload as HelloPayload)
        return
      }

      if (frame.type === 'hello') throw new ApiError('INVALID_MESSAGE')
      const peer = this.peers.get(meta.peerId)
      if (peer === undefined) throw new ApiError('AUTH_INVALID')
      this.store.get(peer.id)

      // Ordinary frames update memory immediately. Bound the interval between
      // attachment updates even on deployments with very short heartbeats.
      peer.lastSeen = now
      if (meta.mirroredAt === undefined || now - meta.mirroredAt >= Math.min(60_000, this.pingIntervalMs)) {
        this.persistPeerLiveness(peer, now, meta)
      }

      if (this.isDroppedLinkFrame(peer, frame)) return
      await this.handle(peer, frame)
    } catch (error) {
      const code = error instanceof ApiError ? error.code : 'INVALID_MESSAGE'
      this.logger.warn('ws_message_error', {
        code,
        peerId: safeText(meta.peerId) || undefined,
        // Never log error.message: JSON parse failures echo the payload.
        errorName: errorName(error),
      })
      const connectionId = (frame?.payload as { connectionId?: unknown } | undefined)?.connectionId
      if (meta.peerId !== '' && typeof connectionId === 'string' && code !== 'RATE_LIMITED') {
        const link = this.links.get(connectionId)
        if (link && (link.host === meta.peerId || link.client === meta.peerId)) {
          await this.drop(link, code)
          return
        }
        try { ws.send(JSON.stringify(createControlFrame('error', { code, message: code, connectionId, retryable: false }))) } catch { /* closing anyway */ }
        return
      }
      try { ws.send(JSON.stringify(createControlFrame('error', { code, message: code, retryable: false }))) } catch { /* closing anyway */ }
      if (meta.peerId !== '') await this.disconnect(meta.peerId, code)
      else safeClose(ws, 4001, code)
    }
  }

  private async completeHello(ws: SocketLike, meta: PeerMeta, p: HelloPayload): Promise<void> {
    const device = this.store.authenticate(p.accessToken).descriptor
    if (device.deviceId !== p.deviceId || device.role !== p.role) throw new ApiError('AUTH_INVALID')
    if (!p.protocols.includes(1)) throw new ApiError('UNSUPPORTED_VERSION')
    // Store.touch stays synchronous; a durable hello flushes before the ack so
    // a failed write can never leave a confirmed session unpersisted.
    this.store.touch(device.deviceId, p.clientVersion, p.harnessVersion)
    try {
      await this.store.flush()
    } catch (error) {
      this.logger.warn('ws_hello_persist_failed', { errorName: errorName(error) })
      throw new ApiError('INTERNAL_ERROR', 503)
    }
    if (ws.readyState !== WS_OPEN) return

    await this.disconnect(device.deviceId, 'CONNECTION_REPLACED')
    const now = Date.now()
    const next: PeerMeta = {
      ...meta,
      peerId: device.deviceId,
      role: device.role,
      // Keep the negotiated set (what hello.ack advertises), so a link can never
      // coordinate a transport this Server did not offer — e.g. TURN while no
      // TURN deployment is configured.
      capabilities: this.negotiatedCapabilities(p.capabilities),
      version: p.clientVersion ?? device.clientVersion,
      lastSeen: now,
      lastPong: now,
      mirroredAt: now,
    }
    delete next.pingedAt
    saveMeta(ws, next)
    const peer: Peer = { ws, ...next, id: next.peerId }
    this.peers.set(next.peerId, peer)
    this.logger.info('ws_hello_authenticated', {
      deviceId: safeText(next.peerId),
      role: next.role,
      clientVersion: safeText(next.version),
      capabilities: next.capabilities.filter(capability => typeof capability === 'string' && SAFE_TEXT.test(capability)).slice(0, 8),
    })
    // Arm before the ack: once a client observes hello.ack the sweep alarm must
    // already be restored, even if the room was empty a moment ago.
    await this.armAlarm(true)
    // A replacement connection may have won during the await: never ack
    // whichever peer happens to occupy the slot now.
    if (this.peers.get(next.peerId) !== peer || ws.readyState !== WS_OPEN) return
    const webrtcEnabled = next.capabilities.some(capability =>
      capability === 'transport.lan' || capability === 'transport.p2p' || capability === 'transport.turn')
    const webrtcFallbackTimeoutMs = webrtcEnabled && !this.turnEnabled
      ? DIRECT_ONLY_WEBRTC_FALLBACK_TIMEOUT_MS
      : WEBRTC_FALLBACK_TIMEOUT_MS
    this.send(peer, createControlFrame('hello.ack', {
      protocol: 1,
      serverVersion: 'self-hosted/0.1.0',
      connectionSessionId: randomUUID(),
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      maxControlFrameBytes: MAX_CONTROL_FRAME_BYTES,
      maxRelayFrameBytes: MAX_RELAY_FRAME_BYTES,
      capabilities: next.capabilities,
      webrtcEnabled,
      webrtcFallbackTimeoutMs,
    }))
  }

  /** Mirror the awake peer's liveness markers into its durable attachment. */
  private persistPeerLiveness(peer: Peer, now = Date.now(), stored = loadMeta(peer.ws)): void {
    if (stored === undefined) return
    const next: PeerMeta = {
      ...stored,
      lastSeen: Math.max(stored.lastSeen, peer.lastSeen),
      lastPong: Math.max(stored.lastPong, peer.lastPong),
      mirroredAt: now,
    }
    if (peer.pingedAt !== undefined) next.pingedAt = peer.pingedAt
    else delete next.pingedAt
    saveMeta(peer.ws, next)
  }

  /** Reconcile the attachment copy with fresher awake state (single liveness source). */
  private liveMeta(meta: PeerMeta): PeerMeta {
    if (meta.peerId === '') return meta
    const peer = this.peers.get(meta.peerId)
    if (peer === undefined) return meta
    const next: PeerMeta = {
      ...meta,
      lastSeen: Math.max(meta.lastSeen, peer.lastSeen),
      lastPong: Math.max(meta.lastPong, peer.lastPong),
    }
    if (peer.pingedAt !== undefined) next.pingedAt = peer.pingedAt
    else delete next.pingedAt
    return next
  }

  private send(peer: Peer, frame: ControlFrame): void {
    if (peer.ws.readyState !== WS_OPEN) return
    if (peer.ws.bufferedAmount > 4 * MAX_RELAY_FRAME_BYTES) { void this.disconnect(peer.id, 'SLOW_CONSUMER'); return }
    try { peer.ws.send(JSON.stringify(frame)) } catch { void this.disconnect(peer.id, 'CONNECTION_FAILED') }
  }

  /**
   * Remove a link from the awake maps and notify its endpoints synchronously.
   * Callers either persist once after a batch or use drop() for a single link.
   */
  private dropLink(link: Link, code: string): void {
    this.links.delete(link.id)
    this.recordDroppedLink(link)
    for (const id of [link.host, link.client]) {
      const p = this.peers.get(id)
      if (p && (p.role === 'client' || modernHost(p.version))) {
        this.send(p, createControlFrame('error', { code, message: code, connectionId: link.id, retryable: true }))
      }
    }
  }

  private async dropLinks(links: Link[], code: string): Promise<void> {
    if (links.length === 0) return
    for (const link of links) this.dropLink(link, code)
    // Persist immediately: the object can be evicted before the next alarm, and
    // a stale persisted link must never come back after the drop.
    await this.persistLinks()
  }

  private async drop(link: Link, code: string): Promise<void> {
    await this.dropLinks([link], code)
  }

  async disconnect(id: string, code: string): Promise<void> {
    const peer = this.peers.get(id)
    this.peers.delete(id)
    // The digest's durable copy lives in the socket attachment, which dies with
    // the socket: forget the awake projection too, and tell the embedder.
    const hadAttention = this.attentionStates.delete(id)
    if (peer?.role === 'host' || hadAttention) this.onAttentionClear?.(id)
    const links = [...this.links.values()].filter(link => link.host === id || link.client === id)
    if (links.length > 0) await this.dropLinks(links, code)
    if (!peer) return
    this.logger.info('ws_peer_disconnected', { peerId: safeText(id), code })
    safeClose(peer.ws, code === 'CONNECTION_REPLACED' ? 4003 : 4001, code)
    if (this.dirty) this.markDirty()
  }

  // -------------------------------------------------------------------------
  // Alarm: sweep + persistence (replaces upstream's setInterval heartbeat)
  // -------------------------------------------------------------------------

  async onAlarm(): Promise<void> {
    if (this.closed) return
    const now = Date.now()
    const sockets = this.host.getWebSockets()

    // Fast path for an empty room: nothing can expire. Flush any pending write
    // once, then let the alarm lapse instead of waking forever on an idle DO.
    if (sockets.length === 0) {
      if (this.dirty) {
        await this.ensureLoaded()
        this.pruneDroppedLinks(now)
        await this.persistLinks()
      }
      if (this.dirty) {
        await this.host.storage.setAlarm(now + this.sweepIdleIntervalMs)
      }
      return
    }

    await this.ensureLoaded()
    const closedSockets = new Set<SocketLike>()
    for (const ws of sockets) {
      if (ws.readyState !== WS_OPEN) continue
      const rawMeta = loadMeta(ws)
      if (rawMeta === undefined) continue
      const meta = this.liveMeta(rawMeta)

      // a) never completed the handshake
      if (this.isPreHandshake(meta)) {
        if (now - meta.connectedAt > this.helloTimeoutMs) {
          this.logger.info('closing un-handshaked socket (timeout)')
          safeClose(ws, 4001, 'HELLO_TIMEOUT')
          closedSockets.add(ws)
        }
        continue
      }
      // b) silent peer: any authenticated frame refreshes liveness, so no
      //    activity across a full threshold means the connection is dead even
      //    though TCP is not.
      const lastActivity = Math.max(meta.lastSeen, meta.lastPong)
      if (now - lastActivity > this.heartbeatDisconnectMs) {
        this.logger.warn('ws_heartbeat_timeout', {
          peerId: safeText(meta.peerId),
          role: meta.role,
          elapsedMs: now - lastActivity,
          thresholdMs: this.heartbeatDisconnectMs,
        })
        await this.disconnect(meta.peerId, 'CONNECTION_FAILED')
        closedSockets.add(ws)
        continue
      }
      // c) keepalive, only for peers that have gone quiet. An established tunnel
      //    already emits a connection-lease request every 25 s, which refreshes
      //    lastSeen; pinging those peers would be a pure waste of a wake-up.
      const peer = this.peers.get(meta.peerId)
      if (peer !== undefined && now - Math.max(lastActivity, meta.pingedAt ?? 0) >= this.pingIntervalMs) {
        peer.nonce = randomUUID()
        peer.pingedAt = now
        // Persist pingedAt into the attachment: the next wake-up (and any
        // post-eviction instance) reads it to avoid re-pinging one second later.
        this.persistPeerLiveness(peer, now)
        this.send(peer, createControlFrame('ping', { nonce: peer.nonce }))
      }
    }

    const expired = [...this.links.values()].filter(link => link.stage !== 'ready' && now - link.created > 30_000)
    if (expired.length > 0) await this.dropLinks(expired, 'CONNECTION_FAILED')
    this.pruneDroppedLinks(now)

    // Persist before deciding to sleep: links and counters must survive eviction.
    if (this.dirty) await this.persistLinks()

    const delay = this.nextAlarmDelay(now, closedSockets)
    if (delay === undefined) return
    // Propagate scheduling failures so the platform can retry this alarm.
    await this.host.storage.setAlarm(now + delay)
  }

  /**
   * Adaptive cadence. While sockets exist the alarm tracks the earliest
   * per-socket deadline (so a handshake timeout or idle expiry fires on time).
   * An empty room with nothing pending does not reschedule at all; the accept
   * path restores the alarm when a new socket arrives.
   */
  private nextAlarmDelay(now: number, skip?: Set<SocketLike>): number | undefined {
    let earliest = Infinity
    for (const ws of this.host.getWebSockets()) {
      if (ws.readyState !== WS_OPEN || skip?.has(ws)) continue
      const rawMeta = loadMeta(ws)
      if (rawMeta === undefined) continue
      const meta = this.liveMeta(rawMeta)
      if (this.isPreHandshake(meta)) {
        earliest = Math.min(earliest, meta.connectedAt + this.helloTimeoutMs)
        continue
      }
      if (!this.peers.has(meta.peerId)) continue
      // Two distinct deadlines matter:
      //   a) death: no activity for heartbeatDisconnectMs -> close the socket
      //   b) keepalive: a peer silent for pingIntervalMs may be dead, so ping it.
      //      `pingedAt` skips past the ping we just sent instead of firing again
      //      one second later.
      const lastActivity = Math.max(meta.lastSeen, meta.lastPong)
      earliest = Math.min(earliest, lastActivity + this.heartbeatDisconnectMs)
      const pingAt = Math.max(lastActivity, meta.pingedAt ?? 0) + this.pingIntervalMs
      earliest = Math.min(earliest, pingAt)
    }
    if (earliest !== Infinity) return Math.max(MIN_ALARM_DELAY_MS, Math.min(this.sweepIntervalMs, earliest - now))
    return this.dirty ? this.sweepIdleIntervalMs : undefined
  }

  /**
   * Arm an alarm no later than `now + DIRTY_DELAY_MS`, never postponing an
   * earlier one.
   *
   * Throttled in memory: `getAlarm()` is itself a storage read, so calling this
   * for every relay frame would turn a chatty tunnel into a stream of billed
   * reads. One probe per `ALARM_PROBE_INTERVAL_MS` is enough — the previous
   * probe either already armed a near alarm or found one that is still pending.
   */
  private async armAlarm(force = false): Promise<void> {
    const now = Date.now()
    if (!force && now - this.lastAlarmProbe < ALARM_PROBE_INTERVAL_MS) return
    this.lastAlarmProbe = now
    const target = now + DIRTY_DELAY_MS
    try {
      const current = await this.host.storage.getAlarm()
      if (current === null || current > target) await this.host.storage.setAlarm(target)
    } catch { /* the alarm loop will recover on the next mutation */ }
  }

  private markDirty(): void {
    this.dirty = true
    void this.armAlarm()
  }

  private persistLinks(): Promise<void> {
    this.dirty = false
    const payload: StoredRouting = {
      links: [...this.links.values()].map(link => ({ ...link, counters: [...link.counters.entries()] })),
      dropped: [...this.droppedLinks.values()].map(entry => ({ ...entry })),
    }
    const write = this.persistChain.then(async () => {
      try {
        await this.host.storage.put(ROUTING_KEY, payload)
      } catch (error) {
        this.logger.warn('persist_links_failed', { errorName: errorName(error) })
        this.dirty = true
        void this.armAlarm()
      }
    })
    this.persistChain = write.catch(() => {})
    return write
  }

  // -------------------------------------------------------------------------
  // Link bookkeeping
  // -------------------------------------------------------------------------

  private pruneDroppedLinks(now: number): void {
    for (const [id, entry] of this.droppedLinks) if (entry.expiresAt <= now) this.droppedLinks.delete(id)
  }

  private evictDroppedLink(id: string): void {
    const entry = this.droppedLinks.get(id)
    this.droppedLinks.delete(id)
    if (entry === undefined || entry.expiresAt <= Date.now()) return
    for (const peerId of [entry.host, entry.client]) {
      const p = this.peers.get(peerId)
      if (p) p.evictedTombstoneUntil = Math.max(p.evictedTombstoneUntil ?? 0, entry.expiresAt)
    }
  }

  private recordDroppedLink(link: Link): void {
    const now = Date.now()
    this.pruneDroppedLinks(now)
    this.droppedLinks.delete(link.id)
    let hostCount = 0
    let oldestForHost: string | undefined
    for (const [id, entry] of this.droppedLinks) {
      if (entry.host === link.host) {
        if (oldestForHost === undefined) oldestForHost = id
        hostCount += 1
      }
    }
    if (hostCount >= MAX_DROPPED_LINKS_PER_HOST && oldestForHost !== undefined) this.evictDroppedLink(oldestForHost)
    while (this.droppedLinks.size >= MAX_DROPPED_LINKS) {
      const oldest = this.droppedLinks.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.evictDroppedLink(oldest)
    }
    this.droppedLinks.set(link.id, {
      connectionId: link.id,
      host: link.host,
      client: link.client,
      expiresAt: now + DROPPED_LINK_TTL_MS,
      droppedFrames: 0,
    })
  }

  private isDroppedLinkFrame(peer: Peer, frame: ControlFrame): boolean {
    if (frame.type === 'ping' || frame.type === 'pong' || frame.type === 'connect.request' || frame.type === 'host.attention.signal') return false
    const p = frame.payload as Record<string, unknown>
    const id = p.connectionId
    if (typeof id !== 'string' || this.links.has(id)) return false
    const now = Date.now()
    const dropped = this.droppedLinks.get(id)
    if (!dropped) return peer.evictedTombstoneUntil !== undefined && now < peer.evictedTombstoneUntil
    if (dropped.expiresAt <= now) {
      this.droppedLinks.delete(id)
      return false
    }
    if (peer.id !== dropped.host && peer.id !== dropped.client) return false
    dropped.droppedFrames += 1
    if (dropped.droppedFrames === 1) {
      this.logger.debug('ws_stale_link_frames_dropped', { peerId: safeText(peer.id), role: peer.role, connectionId: safeText(id) })
    }
    return true
  }

  droppedLinkFrameCount(connectionId: string): number {
    return this.droppedLinks.get(connectionId)?.droppedFrames ?? 0
  }

  /**
   * Authorize a REST `/api/v1/turn/credentials` request. Only the two devices of
   * an active logical connection may obtain credentials, and only while that
   * connection is still being established (or during an in-band WebRTC upgrade).
   */
  async authorizeIce(deviceId: string, connectionId: string): Promise<boolean> {
    await this.ensureLoaded()
    if (!this.webrtcEnabled) return false
    const link = this.links.get(connectionId)
    if (link === undefined) return false
    if (link.host !== deviceId && link.client !== deviceId) return false
    if (link.stage === 'pending') return false
    if (link.stage === 'ready' && !link.preferredTransports.some(transport => transport !== 'relay')) return false
    return this.peers.has(link.host) && this.peers.has(link.client)
  }

  private supportedCapabilities(): string[] {
    return [
      ...(this.webrtcEnabled
        ? SUPPORTED_TRANSPORTS.filter(capability => capability !== 'transport.turn' || this.turnEnabled)
        : ['transport.relay']),
      ATTENTION_SIGNAL_CAPABILITY,
    ]
  }

  /**
   * Latest accepted AttentionDigest for a connected Host. Callers must have
   * awaited `ensureLoaded()` first (the fetch path does): after an eviction the
   * state is rebuilt from the socket attachments there.
   */
  attentionDigest(deviceId: string): AttentionDigest | undefined {
    if (!this.peers.has(deviceId)) return undefined
    const digest = this.attentionStates.get(deviceId)?.digest
    return digest ? { ...digest } : undefined
  }

  private negotiatedCapabilities(offered: readonly string[]): string[] {
    return this.supportedCapabilities().filter(capability => offered.includes(capability))
  }

  // -------------------------------------------------------------------------
  // Control frames
  // -------------------------------------------------------------------------

  private async handle(peer: Peer, frame: ControlFrame): Promise<void> {
    const p = frame.payload as Record<string, unknown>
    if (frame.type === 'ping') { this.send(peer, createControlFrame('pong', { nonce: p.nonce })); return }
    if (frame.type === 'pong') {
      // A pong is proof of life whether or not it echoes our current nonce: the
      // nonce can be lost to an eviction, and refusing the update would then
      // kill a healthy connection at the next sweep.
      if (peer.nonce !== undefined && p.nonce === peer.nonce) peer.nonce = undefined
      peer.lastPong = Date.now()
      peer.pingedAt = undefined
      // Mirror it now: a later eviction must not resurrect the stale timestamp
      // and let the next alarm kill a healthy connection.
      this.persistPeerLiveness(peer)
      return
    }
    if (frame.type === 'connect.request') {
      const request = frame.payload as ConnectRequestPayload
      if (peer.role !== 'client') throw new ApiError('MEMBERSHIP_REQUIRED')
      const candidateHost = this.peers.get(request.hostDeviceId)
      const candidateActivity = candidateHost ? Math.max(candidateHost.lastSeen, candidateHost.lastPong) : 0
      if (candidateHost && Date.now() - candidateActivity > this.heartbeatDisconnectMs) {
        this.logger.warn('ws_heartbeat_timeout', {
          peerId: candidateHost.id, role: candidateHost.role,
          elapsedMs: Date.now() - candidateActivity, thresholdMs: this.heartbeatDisconnectMs,
        })
        await this.disconnect(candidateHost.id, 'CONNECTION_FAILED')
      }
      const host = this.peers.get(request.hostDeviceId)
      if (!host || host.role !== 'host') { this.send(peer, createControlFrame('error', { code: 'HOST_OFFLINE', message: 'Host is offline.', retryable: true })); return }
      this.store.get(host.id)
      // The link coordinates only transports both peers actually advertised;
      // the Host receives the same intersection so it never sees a transport it
      // could not have negotiated. A Relay-only deployment
      // (`DSH_SERVER_WEBRTC_ENABLED=0`) offers only `transport.relay`, so the
      // intersection can be empty for a WebRTC-only attempt list.
      const preferredTransports = [...new Set(request.preferredTransports)].filter(transport =>
        peer.capabilities.includes(`transport.${transport}`) && host.capabilities.includes(`transport.${transport}`))
      if (preferredTransports.length === 0) {
        // Clients end their attempt list with a relay-only try. On a deployment
        // without `relay` that final attempt can never negotiate, and throwing
        // here would run onMessage's catch, which drops the entire control socket
        // and every other in-flight attempt with it. Answer just this frame with
        // a retryable error instead, exactly like HOST_OFFLINE above.
        this.send(peer, createControlFrame('error', {
          code: 'CAPABILITY_NOT_SUPPORTED',
          message: 'No offered transport is available between these devices.',
          retryable: true,
        }))
        return
      }
      const replaced = [...this.links.values()].filter(old =>
        old.client === peer.id || (old.host === host.id && !modernHost(host.version)))
      for (const old of replaced) this.dropLink(old, 'CONNECTION_REPLACED')
      if (this.links.size >= 256) {
        if (replaced.length > 0) await this.persistLinks()
        throw new ApiError('RATE_LIMITED')
      }
      const link: Link = {
        id: randomUUID(), host: host.id, client: peer.id, stage: 'pending',
        created: Date.now(), counters: new Map(), preferredTransports, iceCandidates: 0,
      }
      this.links.set(link.id, link)
      // Persist immediately: the object may be evicted before the next alarm and
      // then the Host's acceptance would arrive for an unknown connection.
      await this.persistLinks()
      this.send(host, createControlFrame('connect.incoming', {
        connectionId: link.id,
        clientDeviceId: peer.id,
        clientIdentityKey: this.store.get(peer.id).descriptor.identityKey,
        authorization: 'account',
        preferredTransports: link.preferredTransports,
        ...(this.maxUploadBytes === undefined ? {} : { maxUploadBytes: this.maxUploadBytes }),
      }))
      return
    }
    if (frame.type === 'host.attention.signal') {
      this.handleAttentionSignal(peer, frame.payload)
      return
    }
    const id = p.connectionId
    const link = typeof id === 'string' ? this.links.get(id) : undefined
    if (!link || (peer.id !== link.host && peer.id !== link.client)) throw new ApiError('CONNECTION_NOT_FOUND')
    const otherId = peer.id === link.host ? link.client : link.host
    const other = this.peers.get(otherId)
    this.store.get(otherId)
    if (!other) throw new ApiError('CONNECTION_FAILED')
    if (frame.type === 'connect.accepted' || frame.type === 'connect.rejected') {
      if (peer.id !== link.host || link.stage !== 'pending') throw new ApiError('INVALID_MESSAGE')
      if (frame.type === 'connect.rejected') {
        await this.drop(link, 'CONNECTION_REJECTED')
        return
      }
      link.stage = 'accepted'
      await this.persistLinks()
      this.send(other, frame)
      return
    }
    if (p.targetDeviceId !== otherId || link.stage === 'pending') throw new ApiError('CONNECTION_NOT_FOUND')
    if (frame.type.startsWith('signal.')) { this.forwardSignal(link, peer, other, frame); return }
    if (frame.type === 'transport.selected') { this.forwardTransportSelected(link, peer, other, frame.payload as TransportSelectedPayload); return }
    if (frame.type === 'secure.handshake') {
      const step = (frame.payload as SecureHandshakePayload).step
      if (step === 1 && peer.id === link.client && link.stage === 'accepted') link.stage = 'handshake'
      else if (step === 2 && peer.id === link.host && link.stage === 'handshake') link.stage = 'ready'
      else throw new ApiError('INVALID_MESSAGE')
      await this.persistLinks()
    } else if (frame.type === 'relay') {
      // `relay` must have been negotiated on this specific link: a link that
      // only offered direct paths must not carry relay frames.
      if (!link.preferredTransports.includes('relay')) throw new ApiError('INVALID_MESSAGE')
      const counter = (frame.payload as RelayPayload).counter
      if (link.stage !== 'ready' || counter <= (link.counters.get(peer.id) ?? -1)) throw new ApiError('INVALID_MESSAGE')
      link.counters.set(peer.id, counter)
      // Counters are flushed by the alarm rather than per frame; a replayed
      // frame is already rejected by the Noise layer underneath.
      this.markDirty()
    } else throw new ApiError('INVALID_MESSAGE')
    this.send(other, frame)
  }

  /**
   * Handle zero-plaintext `host.attention.signal` from an authenticated Host
   * that negotiated `attention.signal.v1`. Same state machine as upstream
   * (monotonic revision, token bucket, critical/clear priority), with the
   * Hibernation addition that the state is also written into the socket
   * attachment: the Durable Object can be evicted between two signals, so the
   * in-memory map cannot be the only copy of `lastRevision`.
   */
  private handleAttentionSignal(peer: Peer, rawPayload: unknown): void {
    if (peer.role !== 'host') throw new ApiError('MEMBERSHIP_REQUIRED')
    if (!peer.capabilities.includes(ATTENTION_SIGNAL_CAPABILITY)) throw new ApiError('CAPABILITY_NOT_SUPPORTED')
    const { digest } = hostAttentionSignalPayloadSchema.parse(rawPayload)
    const now = Date.now()
    let state = this.attentionStates.get(peer.id)
    if (state === undefined) {
      state = {
        lastRevision: -1,
        tokens: ATTENTION_SIGNAL_BURST,
        lastRefillAt: now,
      }
      this.attentionStates.set(peer.id, state)
    }
    if (digest.revision <= state.lastRevision) return

    state.lastRevision = digest.revision
    state.digest = digest

    const elapsedMs = Math.max(0, now - state.lastRefillAt)
    state.tokens = Math.min(
      ATTENTION_SIGNAL_BURST,
      state.tokens + (elapsedMs / 1000) * ATTENTION_SIGNAL_REFILL_PER_SEC,
    )
    state.lastRefillAt = now

    const isPriority = digest.urgency === 'critical' || digest.urgentKind === 'clear'
    if (state.tokens < 1 && !isPriority) {
      this.saveAttentionState(peer, state)
      this.logger.debug('ws_attention_signal_throttled', {
        peerId: safeText(peer.id),
        revision: digest.revision,
      })
      return
    }

    state.tokens = Math.max(0, state.tokens - 1)
    // One attachment serialization per accepted revision: no DO storage write
    // (that is billed), and the 16 KB attachment cap is far away for a digest.
    this.saveAttentionState(peer, state)
    const hostName = this.store.get(peer.id).descriptor.name
    this.onAttentionSignal?.(peer.id, hostName, digest)
  }

  /** Mirror the in-memory attention state into the socket's attachment. */
  private saveAttentionState(peer: Peer, state: HostAttentionState): void {
    const meta = loadMeta(peer.ws)
    if (meta !== undefined) saveMeta(peer.ws, { ...meta, attention: state })
  }

  private forwardSignal(link: Link, peer: Peer, other: Peer, frame: ControlFrame): void {
    if (link.stage === 'ready') return
    if (!link.preferredTransports.some(transport => transport !== 'relay')) return
    if (frame.type === 'signal.offer') {
      if (peer.id !== link.client) throw new ApiError('INVALID_MESSAGE')
    } else if (frame.type === 'signal.answer') {
      if (peer.id !== link.host) throw new ApiError('INVALID_MESSAGE')
    } else if (frame.type === 'signal.ice') {
      if (++link.iceCandidates > MAX_ICE_CANDIDATES_PER_CONNECTION) throw new ApiError('INVALID_MESSAGE')
    } else {
      throw new ApiError('INVALID_MESSAGE')
    }
    this.send(other, frame)
  }

  /**
   * Forward the initiator's transport choice, gated on the transports the link
   * negotiated. `lan` is downgraded to `p2p` only when the link did not
   * negotiate `transport.lan` (old RC2 peers), as required by docs/protocol.md.
   */
  private forwardTransportSelected(link: Link, peer: Peer, other: Peer, payload: TransportSelectedPayload): void {
    if (peer.id !== link.client) return
    if (link.stage !== 'accepted' && link.stage !== 'handshake') throw new ApiError('INVALID_MESSAGE')
    const transport: TransportName = payload.transport
    if (!(selectedTransports as readonly string[]).includes(transport)) throw new ApiError('INVALID_MESSAGE')
    const selected = transport === 'lan' && !link.preferredTransports.includes('lan') && link.preferredTransports.includes('p2p')
      ? 'p2p'
      : transport
    if (!link.preferredTransports.includes(selected)) throw new ApiError('CAPABILITY_NOT_SUPPORTED')
    if (selected === 'relay' && !modernHost(other.version)) return
    this.send(other, selected === transport
      ? createControlFrame('transport.selected', { ...payload })
      : createControlFrame('transport.selected', { ...payload, transport: selected }))
  }

  // -------------------------------------------------------------------------
  // Upgrade policy
  // -------------------------------------------------------------------------

  /**
   * Validate one /ws/v1/connect upgrade. Returns the rejection reason, or null
   * when the caller may accept the socket. Same path / origin / peer-count
   * policy as upstream, just reachable from the Worker fetch handler.
   */
  rejectUpgrade(rawUrl: string | undefined, origin: string | undefined): { reason: string; path: string; clientCount: number; hasOrigin: boolean } | null {
    const path = requestPath(rawUrl)
    const pathRejected = rawUrl !== '/ws/v1/connect'
    const originRejected = Boolean(origin) && origin !== this.origin
    const clientCount = this.host.getWebSockets().length
    if (!pathRejected && !originRejected && clientCount < 256) return null
    return {
      path: path === '' ? 'unknown' : path,
      reason: pathRejected ? 'invalid_url' : originRejected ? 'origin_mismatch' : 'connection_limit_reached',
      clientCount,
      hasOrigin: Boolean(origin),
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.logger.info('ws_gateway_closing', { clientCount: this.host.getWebSockets().length })
    // A planned shutdown must not leave a stale digest behind for an embedder:
    // same contract as upstream's close().
    for (const id of this.attentionStates.keys()) this.onAttentionClear?.(id)
    this.attentionStates.clear()
    for (const ws of this.host.getWebSockets()) {
      // Resumable clients get an explicit shutdown signal: a process restart is
      // different from heartbeat failure (4001), so clients keep bounded
      // lease-backed session state instead of treating it as a hard failure.
      try {
        if (ws.readyState === WS_OPEN) ws.close(SERVER_SHUTDOWN_CLOSE_CODE, SERVER_SHUTDOWN_CLOSE_REASON)
        else ws.terminate?.()
      } catch { /* already closing */ }
    }
  }
}

/**
 * In-memory peer projection of a socket's attachment. `id` is the historical
 * name for `peerId` used throughout the routing code, kept as a stored alias so
 * both spellings agree.
 */
interface Peer extends PeerMeta {
  ws: SocketLike
  evictedTombstoneUntil?: number
  id: string
}

function saveMeta(ws: SocketLike, meta: PeerMeta): void {
  try { ws.serializeAttachment?.(meta) } catch { /* attachments are best-effort */ }
}

function loadMeta(ws: SocketLike): PeerMeta | undefined {
  try {
    const raw = ws.deserializeAttachment?.()
    if (raw === null || typeof raw !== 'object') return undefined
    const record = raw as Partial<PeerMeta>
    if (typeof record.peerId !== 'string' || typeof record.connectedAt !== 'number') return undefined
    const attention = parseAttentionState(record.attention)
    return {
      peerId: record.peerId,
      role: record.role === 'host' ? 'host' : 'client',
      capabilities: Array.isArray(record.capabilities) ? record.capabilities.filter((c): c is string => typeof c === 'string') : [],
      version: typeof record.version === 'string' ? record.version : '',
      connectedAt: record.connectedAt,
      lastSeen: typeof record.lastSeen === 'number' ? record.lastSeen : record.connectedAt,
      lastPong: typeof record.lastPong === 'number' ? record.lastPong : record.connectedAt,
      ...(typeof record.nonce === 'string' ? { nonce: record.nonce } : {}),
      ...(typeof record.mirroredAt === 'number' ? { mirroredAt: record.mirroredAt } : {}),
      ...(typeof record.pingedAt === 'number' ? { pingedAt: record.pingedAt } : {}),
      ...(attention !== undefined ? { attention } : {}),
    }
  } catch {
    return undefined
  }
}

/** Validate the attachment-stored attention state; a corrupt value is ignored. */
function parseAttentionState(value: unknown): HostAttentionState | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Partial<HostAttentionState>
  if (typeof record.lastRevision !== 'number' || typeof record.tokens !== 'number' || typeof record.lastRefillAt !== 'number') return undefined
  const digest = record.digest
  if (digest !== undefined && (digest === null || typeof digest !== 'object')) return undefined
  return {
    lastRevision: record.lastRevision,
    tokens: record.tokens,
    lastRefillAt: record.lastRefillAt,
    ...(digest !== undefined ? { digest } : {}),
  }
}

function safeClose(ws: SocketLike, code: number, reason: string): void {
  try { ws.close(code, reason) } catch { try { ws.terminate?.() } catch { /* gone */ } }
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}
