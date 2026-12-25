/**
 * Transport capability policy (`DSH_SERVER_TRANSPORTS`).
 *
 * A deployment may advertise fewer transports than it can technically serve.
 * The motivating case: the Worker relay data plane (the gateway forwarding
 * `relay` frames between two peers) costs one Durable Object request per frame,
 * so an operator who has Cloudflare Realtime TURN configured may prefer to take
 * the Worker out of the data path entirely and leave WebRTC/TURN as the only
 * carrier.
 *
 * The policy is a filter over the capability list a peer sees in `hello.ack`: it
 * never changes the wire protocol. A Client whose last attempt is a relay-only
 * `connect.request` therefore gets a clean, retryable `CAPABILITY_NOT_SUPPORTED`
 * error frame instead of a dropped control socket.
 */

/** Transport names as they appear after the `transport.` capability prefix. */
export const TRANSPORT_NAMES = ['lan', 'p2p', 'turn', 'relay'] as const
export type TransportName = (typeof TRANSPORT_NAMES)[number]

/** Capabilities the Server can advertise, in the order it advertises them. */
export const SUPPORTED_TRANSPORTS = ['transport.lan', 'transport.p2p', 'transport.turn', 'transport.relay'] as const

/** Canonical advertise order; `undefined` means unrestricted (historical behaviour). */
export type TransportAllowlist = readonly TransportName[]

const TRANSPORT_PREFIX = 'transport.'
/** The variables this policy is read from; exported so diagnostics stay in sync. */
export const TRANSPORT_ENV_NAME = 'DSH_SERVER_TRANSPORTS'

/** Raised for a syntactically valid but unusable configuration value. */
export class TransportConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TransportConfigError'
  }
}

/**
 * Parse `DSH_SERVER_TRANSPORTS`.
 *
 * Unset (or empty / whitespace-only) returns `undefined`, which keeps the
 * historical behaviour: every transport the deployment can serve is advertised.
 * Otherwise the value must be a comma-separated subset of lan,p2p,turn,relay;
 * anything else fails the boot rather than silently shrinking the policy.
 */
export function parseTransportAllowlist(value: string | undefined): TransportAllowlist | undefined {
  if (value === undefined) return undefined
  const entries = value.split(',').map(entry => entry.trim()).filter(entry => entry !== '')
  if (entries.length === 0) return undefined
  const allowed = new Set<TransportName>()
  for (const entry of entries) {
    // Strict on purpose: a typo must not silently narrow (or widen) the data
    // path. The offending value is deliberately not echoed, because this
    // message ends up in a 503 body any caller can read.
    if (!(TRANSPORT_NAMES as readonly string[]).includes(entry)) {
      throw new TransportConfigError(
        `${TRANSPORT_ENV_NAME} has an unknown transport name; expected a comma-separated subset of ${TRANSPORT_NAMES.join(',')}.`,
      )
    }
    allowed.add(entry as TransportName)
  }
  // Canonical order, so the advertisement does not depend on the env spelling.
  return TRANSPORT_NAMES.filter(name => allowed.has(name))
}

/**
 * Keep only the transport capabilities the allowlist permits.
 *
 * Non-transport capabilities (`attention.signal.v1`) always pass through: the
 * allowlist governs the data plane, not feature negotiation. An unknown
 * `transport.*` capability is dropped once an allowlist exists, because the
 * allowlist is then exhaustive for transports by construction.
 */
export function filterTransportCapabilities(
  capabilities: readonly string[],
  allowlist: TransportAllowlist | undefined,
): string[] {
  if (allowlist === undefined) return [...capabilities]
  const allowed = new Set<string>(allowlist)
  return capabilities.filter(capability =>
    !capability.startsWith(TRANSPORT_PREFIX) || allowed.has(capability.slice(TRANSPORT_PREFIX.length)))
}

/**
 * Boot-time cross-checks that need more context than the value alone. Returns
 * human-readable problems for the `SERVER_MISCONFIGURED` body; empty is valid.
 */
export function validateTransportAllowlist(
  allowlist: TransportAllowlist | undefined,
  options: { readonly turnEnabled: boolean },
): string[] {
  if (allowlist === undefined) return []
  const problems: string[] = []
  if (allowlist.includes('turn') && !options.turnEnabled) {
    problems.push(
      `${TRANSPORT_ENV_NAME} includes "turn" but no TURN provider is configured: set ` +
      'DSH_SERVER_CLOUDFLARE_TURN_KEY_ID and DSH_SERVER_CLOUDFLARE_TURN_API_TOKEN (Cloudflare Realtime TURN), ' +
      'or the self-hosted DSH_SERVER_TURN_* variables.',
    )
  }
  return problems
}
