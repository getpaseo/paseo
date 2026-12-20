export interface FileReadBuffer {
  size: number;
  receivedBytes: number;
  chunks: Uint8Array[];
}

export function appendFileChunk(buffer: FileReadBuffer, chunk: Uint8Array): boolean {
  if (chunk.byteLength === 0) return true;
  if (chunk.byteLength > buffer.size - buffer.receivedBytes) return false;
  buffer.receivedBytes += chunk.byteLength;
  buffer.chunks.push(chunk);
  return true;
}
