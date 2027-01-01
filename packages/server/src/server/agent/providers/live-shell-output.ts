export const LIVE_SHELL_OUTPUT_THROTTLE_MS = 200;
export const LIVE_SHELL_OUTPUT_MAX_BYTES = 64 * 1024;

/**
 * Returns the trailing UTF-8-safe slice of `output` capped to `maxBytes` so
 * live `running` shell tool-call updates stay bounded on the wire without
 * mutating the full buffer kept for completion.
 */
export function sliceLiveShellOutputTail(
  output: string,
  maxBytes = LIVE_SHELL_OUTPUT_MAX_BYTES,
): string {
  if (maxBytes <= 0 || output.length === 0) {
    return "";
  }
  const bytes = Buffer.from(output, "utf8");
  if (bytes.length <= maxBytes) {
    return output;
  }
  let start = bytes.length - maxBytes;
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return bytes.subarray(start).toString("utf8");
}
