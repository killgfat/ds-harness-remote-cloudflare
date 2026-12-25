import { describe, expect, it } from 'vitest'
import { ApiError, Store, hash, type StoreState } from '../src/store.js'

const ACCOUNT = 'owner@example.com'

function emptyState(): StoreState {
  return { version: 1, account: ACCOUNT, salt: 'salt', verifier: 'verifier', devices: {}, tokens: {} }
}

function id(deviceId: string) {
  return 'key-' + deviceId
}

function descriptor(deviceId: string, role: 'host' | 'client' = 'host') {
  return {
    deviceId,
    name: deviceId,
    role,
    platform: role === 'host' ? 'linux' as const : 'web' as const,
    identityKey: id(deviceId),
    clientVersion: '0.6.4',
  }
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function expectApiError(fn: () => unknown, code: string): void {
  try {
    fn()
    throw new Error('expected ApiError ' + code)
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).code).toBe(code)
  }
}

describe('Store persistence failure recovery', () => {
  it('reports persist failures from flush and rolls back to the last committed state', async () => {
    const persisted: StoreState[] = []
    let fail = false
    const store = new Store(emptyState(), ACCOUNT, async snapshot => {
      if (fail) throw new Error('simulated write failure')
      persisted.push(clone(snapshot))
    })

    store.register(descriptor('d1'))
    await store.flush()
    expect(persisted).toHaveLength(1)

    store.rename('d1', 'renamed')
    await store.flush()
    expect(store.get('d1').descriptor.name).toBe('renamed')

    fail = true
    store.rename('d1', 'lost')
    await expect(store.flush()).rejects.toThrow('simulated write failure')
    expect(store.get('d1').descriptor.name).toBe('renamed')

    fail = false
    store.rename('d1', 'after-recovery')
    await store.flush()
    expect(store.get('d1').descriptor.name).toBe('after-recovery')
    expect(persisted.at(-1)!.devices.d1!.descriptor.name).toBe('after-recovery')
  })

  it('drops queued writes that depend on a failed snapshot and keeps future writes usable', async () => {
    const persisted: StoreState[] = []
    let calls = 0
    let enteredSecond!: () => void
    const secondEntered = new Promise<void>(resolve => { enteredSecond = resolve })
    let rejectSecond!: (error: Error) => void
    const secondGate = new Promise<void>((_resolve, reject) => { rejectSecond = reject })
    const store = new Store(emptyState(), ACCOUNT, async snapshot => {
      calls++
      persisted.push(clone(snapshot))
      if (calls === 2) {
        enteredSecond()
        await secondGate
      }
    })

    const initial = store.register(descriptor('d1'))
    await store.flush()

    // Two consecutive writes: the first fails, and the second snapshot was
    // computed on top of the failed mutation.
    store.rename('d1', 'will-fail')
    store.rename('d1', 'dependent')
    const flushing = store.flush()
    await secondEntered
    rejectSecond(new Error('first write failed'))
    await expect(flushing).rejects.toThrow('first write failed')

    expect(persisted).toHaveLength(2)
    expect(store.get('d1').descriptor.name).toBe('d1')
    expect(store.list()).toHaveLength(1)
    expect(store.authenticate(initial.accessToken).descriptor.deviceId).toBe('d1')

    // A new write starts from the rolled-back committed state, not from either
    // of the dropped snapshots, and succeeds on its own.
    store.rename('d1', 'fresh')
    await store.flush()
    expect(calls).toBe(3)
    expect(persisted.at(-1)!.devices.d1!.descriptor.name).toBe('fresh')
    expect(store.get('d1').descriptor.name).toBe('fresh')
  })

  it('disconnects only after a committed revoke and keeps prior refresh recovery usable on failure', async () => {
    let fail = false
    const store = new Store(emptyState(), ACCOUNT, async () => {
      if (fail) throw new Error('revoke failed')
    })
    const initial = store.register(descriptor('d1'))
    await store.flush()
    const rotated = store.refresh('d1', initial.refreshToken)
    await store.flush()

    const invalidated: string[] = []
    store.onInvalidate = id => { invalidated.push(id) }
    fail = true
    store.revoke('d1')
    await expect(store.flush()).rejects.toThrow('revoke failed')
    expect(invalidated).toEqual([])
    expect(store.authenticate(rotated.accessToken).descriptor.deviceId).toBe('d1')
    expect(store.refresh('d1', initial.refreshToken)).toEqual(rotated)
    await store.flush()

    fail = false
    store.revoke('d1')
    await store.flush()
    expect(invalidated).toEqual(['d1'])
    expectApiError(() => store.authenticate(rotated.accessToken), 'AUTH_INVALID')
  })

  it('does not revive an old failure when a new write is queued', async () => {
    let fail = true
    const persisted: StoreState[] = []
    const store = new Store(emptyState(), ACCOUNT, async snapshot => {
      if (fail) throw new Error('old failure')
      persisted.push(clone(snapshot))
    })

    store.register(descriptor('d1'))
    await expect(store.flush()).rejects.toThrow('old failure')
    expect(store.list()).toHaveLength(0)

    fail = false
    const tokens = store.register(descriptor('d1'))
    await store.flush()
    expect(store.authenticate(tokens.accessToken).descriptor.deviceId).toBe('d1')
    expect(persisted).toHaveLength(1)
    await store.flush()
  })
})

describe('Store registration atomicity and capacity', () => {
  it('checks capacity before mutating and performs one atomic write on success', async () => {
    const state = emptyState()
    const expires = Date.now() + 86_400_000
    for (let i = 0; i < 16384; i++) {
      state.tokens['t' + i] = { kind: 'refresh', deviceId: 'other', expires, used: false }
    }
    let writes = 0
    const store = new Store(state, ACCOUNT, async () => { writes++ })

    expectApiError(() => store.register(descriptor('new-device')), 'RATE_LIMITED')
    await store.flush()
    expect(writes).toBe(0)
    expect(store.list()).toHaveLength(0)
    expect(state.devices).toEqual({})

    const okState = emptyState()
    let okWrites = 0
    const okStore = new Store(okState, ACCOUNT, async () => { okWrites++ })
    okStore.register(descriptor('d1'))
    await okStore.flush()
    expect(okWrites).toBe(1)
  })

  it('keeps old credentials and removes a new device when register persistence fails', async () => {
    let fail = false
    const persisted: StoreState[] = []
    const store = new Store(emptyState(), ACCOUNT, async snapshot => {
      if (fail) throw new Error('register persist failed')
      persisted.push(clone(snapshot))
    })

    const first = store.register(descriptor('d1'))
    await store.flush()

    // Re-registering an existing device rotates its credentials, but a failed
    // write must restore the previously committed ones.
    fail = true
    const rotated = store.register(descriptor('d1'))
    await expect(store.flush()).rejects.toThrow('register persist failed')
    expect(store.authenticate(first.accessToken).descriptor.deviceId).toBe('d1')
    expectApiError(() => store.authenticate(rotated.accessToken), 'AUTH_INVALID')

    // Registering a brand-new device must not leave it behind after failure.
    store.register(descriptor('new-device'))
    await expect(store.flush()).rejects.toThrow('register persist failed')
    expect(store.list().map(d => d.descriptor.deviceId)).toEqual(['d1'])
    expectApiError(() => store.get('new-device'), 'DEVICE_NOT_FOUND')
    expect(persisted).toHaveLength(1)

    fail = false
    const retried = store.refresh('d1', first.refreshToken)
    await store.flush()
    expect(store.authenticate(retried.accessToken).descriptor.deviceId).toBe('d1')
  })

  it('rolls back a failed refresh rotation so the old refresh token still works', async () => {
    let fail = false
    const store = new Store(emptyState(), ACCOUNT, async () => {
      if (fail) throw new Error('refresh persist failed')
    })

    const initial = store.register(descriptor('d1'))
    await store.flush()
    fail = true
    const rotated = store.refresh('d1', initial.refreshToken)
    await expect(store.flush()).rejects.toThrow('refresh persist failed')
    expectApiError(() => store.authenticate(rotated.accessToken), 'AUTH_INVALID')
    expect(store.authenticate(initial.accessToken).descriptor.deviceId).toBe('d1')

    fail = false
    const retried = store.refresh('d1', initial.refreshToken)
    await store.flush()
    expect(store.authenticate(retried.accessToken).descriptor.deviceId).toBe('d1')
  })
})

describe('Store refresh history cleanup and recovery', () => {
  it('keeps the latest lost-response recovery, invalidates older used tokens and preserves other devices', async () => {
    const persisted: StoreState[] = []
    const store = new Store(emptyState(), ACCOUNT, async snapshot => { persisted.push(clone(snapshot)) })

    const other = store.register(descriptor('other', 'client'))
    let current = store.register(descriptor('d1'))
    await store.flush()

    const consumed: string[] = []
    for (let i = 0; i < 16; i++) {
      consumed.push(current.refreshToken)
      current = store.refresh('d1', current.refreshToken)
    }
    await store.flush()

    // Replaying the most recently consumed token still recovers the same pair.
    const recovered = store.refresh('d1', consumed.at(-1)!)
    expect(recovered.accessToken).toBe(current.accessToken)
    expect(recovered.refreshToken).toBe(current.refreshToken)

    // Older used history returns AUTH_INVALID rather than growing forever.
    expectApiError(() => store.refresh('d1', consumed[0]!), 'AUTH_INVALID')
    expectApiError(() => store.refresh('d1', consumed[5]!), 'AUTH_INVALID')

    const snapshot = persisted.at(-1)!
    const usedRefreshForD1 = Object.values(snapshot.tokens)
      .filter(token => token.kind === 'refresh' && token.deviceId === 'd1' && token.used)
    expect(usedRefreshForD1).toHaveLength(1)
    expect(snapshot.tokens[hash(consumed.at(-1)!)]).toBeDefined()

    // Unrelated credentials of another device are preserved and usable.
    expect(snapshot.tokens[hash(other.accessToken)]).toBeDefined()
    expect(snapshot.tokens[hash(other.refreshToken)]).toBeDefined()
    expect(store.authenticate(other.accessToken).descriptor.deviceId).toBe('other')
    const otherRotated = store.refresh('other', other.refreshToken)
    await store.flush()
    expect(store.authenticate(otherRotated.accessToken).descriptor.deviceId).toBe('other')
  })
})
