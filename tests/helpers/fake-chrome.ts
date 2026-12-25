// A just-big-enough chrome.storage.local for unit tests: async callbacks, lastError on
// failure, and onChanged events - the three behaviours storage.ts depends on.

type Listener = (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>) => void

export interface FakeChrome {
  data: Map<string, unknown>
  /** Every write, in order, as [key, value] ("remove" writes undefined). */
  writes: [string, unknown][]
  /** Make the next set() fail with this message, as chrome.runtime.lastError does. */
  failNextSet(message: string): void
  /** Make the next get() of `key` fail, as a corrupt or closing store does. */
  failNextGet(key: string): void
  install(): void
}

export function fakeChrome(initial: Record<string, unknown> = {}): FakeChrome {
  const data = new Map<string, unknown>(Object.entries(structuredClone(initial)))
  const writes: [string, unknown][] = []
  const listeners = new Set<Listener>()
  let failure: string | null = null
  let failingKey: string | null = null
  const turn = () => new Promise((r) => setTimeout(r, 0))

  const emit = (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>) => {
    for (const l of listeners) l(structuredClone(changes))
  }

  const local = {
    async get(key: string) {
      await turn()
      if (key === failingKey) {
        failingKey = null
        throw new Error('IO error')
      }
      return data.has(key) ? { [key]: structuredClone(data.get(key)) } : {}
    },
    async set(items: Record<string, unknown>) {
      await turn()
      if (failure) {
        const message = failure
        failure = null
        throw new Error(message)
      }
      const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {}
      for (const [k, v] of Object.entries(items)) {
        changes[k] = { oldValue: data.get(k), newValue: structuredClone(v) }
        data.set(k, structuredClone(v))
        writes.push([k, structuredClone(v)])
      }
      emit(changes)
    },
    async remove(key: string) {
      await turn()
      const had = data.has(key)
      const old = data.get(key)
      data.delete(key)
      writes.push([key, undefined])
      if (had) emit({ [key]: { oldValue: old } })
    },
    onChanged: {
      addListener: (l: Listener) => listeners.add(l),
    },
  }

  return {
    data,
    writes,
    failNextSet(message: string) { failure = message },
    failNextGet(key: string) { failingKey = key },
    install() {
      ;(globalThis as any).chrome = { storage: { local } }
    },
  }
}
