// V8 SlicedString::kMinLength. Shorter slices are already flat, so copying them is wasted work.
const MIN_SLICED_STRING_LENGTH = 13;
// Reused 8 KiB scratch buffer avoids per-string Buffer allocations for short/medium strings.
// Synchronous write + toString with no awaits keeps this pure and reentrant in single-threaded JS.
const SCRATCH_MAX_CODE_UNITS = 4096;
const SCRATCH_BUFFER = Buffer.allocUnsafe(SCRATCH_MAX_CODE_UNITS * 2);

/**
 * Copies retained strings so V8 SlicedStrings never pin large backing buffers
 * (such as `packed-refs` or multi-hundred-KB `.git/config` files) in memory.
 */
export function ownRetainedString(value: string): string {
  if (value.length < MIN_SLICED_STRING_LENGTH) {
    return value;
  }
  if (value.length <= SCRATCH_MAX_CODE_UNITS) {
    const bytes = value.length * 2;
    SCRATCH_BUFFER.write(value, 0, bytes, "utf16le");
    return SCRATCH_BUFFER.toString("utf16le", 0, bytes);
  }
  return Buffer.from(value, "utf16le").toString("utf16le");
}
