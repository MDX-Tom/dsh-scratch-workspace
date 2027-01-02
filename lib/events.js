/**
 * Tiny host-side event hub used to invalidate browser-side session-list
 * snapshots after a physical session directory rename.
 * @module dsh-scratch-workspace/lib/events
 */

/**
 * Create an event hub with isolated subscriber failures.
 * @returns {{ subscribe(listener: (event: object) => void): () => void, emit(event: object): void }}
 */
export function createEventHub() {
  const listeners = new Set()

  return {
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    emit(event) {
      if (event === null || typeof event !== 'object') return
      for (const listener of [...listeners]) {
        try {
          listener(event)
        } catch {}
      }
    },
  }
}
