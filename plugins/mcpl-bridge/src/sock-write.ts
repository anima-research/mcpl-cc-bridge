/**
 * Whole writes on a Bun socket. `socket.write` hands the kernel what fits in
 * its buffer (about 8 KB on a macOS unix socket) and returns how much that
 * was; the rest is the caller's to send when the socket drains. A caller that
 * writes once and ends cuts every longer message: a hook reply carrying a
 * long <held> block, a tool list, a prompt on its way to the adapter.
 */
type Writable = { write(data: Uint8Array): number }

const unsent = new WeakMap<object, { rest: Uint8Array; then?: () => void }>()

/** Write all of `data`, across as many drains as it takes; `then` runs once the last byte is handed over. */
export function writeAll(socket: Writable, data: string | Uint8Array, then?: () => void): void {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  const sent = socket.write(bytes)
  if (sent < 0) return // closed under us
  if (sent < bytes.length) {
    unsent.set(socket, { rest: bytes.subarray(sent), then })
    return
  }
  unsent.delete(socket)
  then?.()
}

/** The socket's `drain` handler: send what the last write left. */
export function drain(socket: Writable): void {
  const left = unsent.get(socket)
  if (left) writeAll(socket, left.rest, left.then)
}
