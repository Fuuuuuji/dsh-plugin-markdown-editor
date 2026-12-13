/**
 * Tiny cross-React-root bridge between the document body and the native
 * document-header action slot. The body publishes word count, save status and
 * actions; the native header subscribes.
 */

/** @type {Map<string, object>} */
const bridges = new Map()

/**
 * Get or create the header bridge for one tab.
 * @param {string} tabId - owning tab identity.
 * @returns {object} stable bridge with getSnapshot/subscribe/setSnapshot/clear.
 */
export function ensureHeaderBridge(tabId) {
  let bridge = bridges.get(tabId)
  if (bridge !== undefined) return bridge
  let snapshot = null
  const listeners = new Set()
  bridge = {
    /** @returns {object | null} current snapshot. */
    getSnapshot() {
      return snapshot
    },
    /**
     * Subscribe to snapshot changes.
     * @param {() => void} listener - change callback.
     * @returns {() => void} unsubscribe.
     */
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** @param {object | null} next - latest snapshot. */
    setSnapshot(next) {
      snapshot = next
      for (const listener of listeners) listener()
    },
    /** Remove the bridge when its tab closes. */
    clear() {
      if (bridges.get(tabId) === bridge) bridges.delete(tabId)
      snapshot = null
      for (const listener of listeners) listener()
    },
  }
  bridges.set(tabId, bridge)
  return bridge
}
