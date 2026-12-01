import { useCallback, useEffect, useRef, useState } from 'react'

export type Resource<T> = {
  data: T | undefined
  error: unknown
  loading: boolean
  /** Fetch again; keeps showing the current data while loading. */
  reload: () => Promise<void>
  /** Replace the data locally (after a mutation that returned the new value). */
  set: (data: T) => void
}

type State<T> = { key: string | null; data: T | undefined; error: unknown; loading: boolean }

/**
 * Load data for a component: refetches when `key` changes, ignores answers that arrive after
 * a newer request started, and can poll every `pollMs` while `shouldPoll(data)` holds.
 */
export function useResource<T>(
  key: string | null,
  load: (signal: AbortSignal) => Promise<T>,
  options: { pollMs?: number; shouldPoll?: (data: T) => boolean } = {},
): Resource<T> {
  const [state, setState] = useState<State<T>>({ key, data: undefined, error: null, loading: key !== null })
  const loadRef = useRef(load)
  const optionsRef = useRef(options)
  const generation = useRef(0)

  useEffect(() => {
    loadRef.current = load
    optionsRef.current = options
  })

  // A new key means different data: forget the old answer while rendering, not in an effect.
  if (state.key !== key) {
    setState({ key, data: undefined, error: null, loading: key !== null })
  }

  const fetchNow = useCallback(async (): Promise<void> => {
    if (key === null) return
    const mine = ++generation.current
    try {
      const result = await loadRef.current(new AbortController().signal)
      if (mine === generation.current) setState({ key, data: result, error: null, loading: false })
    } catch (err) {
      if (mine === generation.current && !(err instanceof DOMException && err.name === 'AbortError')) {
        setState((s) => ({ ...s, error: err, loading: false }))
      }
    }
  }, [key])

  const reload = useCallback(async () => {
    setState((s) => ({ ...s, loading: true }))
    await fetchNow()
  }, [fetchNow])

  useEffect(() => {
    void fetchNow()
    return () => {
      generation.current += 1
    }
  }, [fetchNow])

  const { data } = state
  useEffect(() => {
    const { pollMs, shouldPoll } = optionsRef.current
    if (!pollMs || data === undefined || (shouldPoll && !shouldPoll(data))) return
    const timer = window.setTimeout(() => void fetchNow(), pollMs)
    return () => window.clearTimeout(timer)
  }, [data, fetchNow])

  const set = useCallback((next: T) => setState((s) => ({ ...s, data: next })), [])

  return { data: state.data, error: state.error, loading: state.loading, reload, set }
}
