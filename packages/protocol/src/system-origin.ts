export const MAX_SYSTEM_ORIGIN_LENGTH = 128;

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Trim and validate a system-origin label (1..128 chars, no ASCII control characters). */
export function normalizeSystemOrigin(raw: string): string | null {
  if (hasAsciiControlChar(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SYSTEM_ORIGIN_LENGTH) return null;
  return trimmed;
}
