import { utf8ByteLength } from "@/utils/utf8-byte-length";

// The size the row stores report for a serialized JSON payload.
export function replicaPayloadBytes(payload: string): number {
  return utf8ByteLength(payload);
}
