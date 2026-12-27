/**
 * A new terminal id: `trm_` and 64 random bits as lowercase hex. Lowercase keeps case-insensitive
 * prefix lookup valid. Readers treat ids as opaque, and older terminals have UUIDs.
 */
export function createTerminalId(): string {
  // getRandomValues, unlike randomUUID and node:crypto, exists in every runtime that mints ids.
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(8));
  return `trm_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Abbreviates a terminal id for compact display. A `trm_` id keeps its prefix plus eight hex
 * characters; older UUID ids keep eight characters.
 */
export function formatShortTerminalId(id: string): string {
  return id.slice(0, id.startsWith("trm_") ? 12 : 8);
}
