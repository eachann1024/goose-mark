import { create, type StateCreator, type StoreApi } from 'zustand'

/**
 * Zustand bound store hook that requires an explicit selector.
 * Removes the zero-argument overload so bare `useStore()` subscriptions fail at compile time,
 * while preserving `.getState()`, `.setState()`, and `.subscribe()`.
 */
export type SelectorBoundStore<T> = {
  <U>(selector: (state: T) => U): U
} & StoreApi<T>

export function createSelectorStore<T>(
  initializer: StateCreator<T, [], []>
): SelectorBoundStore<T> {
  return create<T>()(initializer) as SelectorBoundStore<T>
}
