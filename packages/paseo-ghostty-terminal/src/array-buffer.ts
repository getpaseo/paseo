/**
 * An `ArrayBuffer` holding exactly `bytes`. The native module rejects a
 * `Uint8Array`, and passing `bytes.buffer` for a view would send its neighbours.
 */
export function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const { buffer, byteOffset, byteLength } = bytes;
  if (buffer instanceof ArrayBuffer && byteOffset === 0 && byteLength === buffer.byteLength) {
    return buffer;
  }
  return new Uint8Array(bytes).buffer;
}
