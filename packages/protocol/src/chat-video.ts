/** The client writes one response at a time to disk, across direct and relayed sessions. */
export const MAX_CHAT_VIDEO_BYTES = 256 * 1024 * 1024;
export const MAX_CHAT_VIDEO_RANGE_BYTES = 2 * 1024 * 1024;

export interface ChatVideoRange {
  offset: number;
  length: number;
  revision?: string;
}

export function assertChatVideoRange({ offset, length, revision }: ChatVideoRange): void {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset >= MAX_CHAT_VIDEO_BYTES ||
    !Number.isSafeInteger(length) ||
    length <= 0 ||
    length > MAX_CHAT_VIDEO_RANGE_BYTES
  ) {
    throw new RangeError("Invalid video range");
  }
  if (offset > 0 && !revision) {
    throw new Error("A video revision is required to continue reading");
  }
}
