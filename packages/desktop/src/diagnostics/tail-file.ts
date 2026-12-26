import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";

const CHUNK_SIZE = 16 * 1024;
const NEWLINE_BYTE = 0x0a;

interface TailFileOptions {
  throwOnReadError?: boolean;
}

export function tailFile(filePath: string, lines = 50, options: TailFileOptions = {}): string {
  try {
    if (lines < 1 || !Number.isFinite(lines)) {
      return sliceTailLines(readFileSync(filePath, "utf-8"), lines);
    }

    const fd = openSync(filePath, "r");
    try {
      const stats = fstatSync(fd);
      if (!stats.isFile()) {
        return sliceTailLines(readFileSync(fd, "utf-8"), lines);
      }

      if (stats.size === 0) {
        return "";
      }

      const tailBuffer = readTailBytes(fd, stats.size, Math.trunc(lines));
      if (tailBuffer.length === 0) {
        return "";
      }

      return sliceTailLines(tailBuffer.toString("utf-8"), lines);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (options.throwOnReadError && !isMissingFileError(error)) {
      throw error;
    }
    return "";
  }
}

function sliceTailLines(content: string, lines: number): string {
  return content.split("\n").filter(Boolean).slice(-lines).join("\n");
}

function readTailBytes(fd: number, fileSize: number, targetLines: number): Buffer {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let position = fileSize;
  let nonEmptyLines = 0;
  let seenNonNewline = false;

  while (position > 0) {
    const toRead = Math.min(CHUNK_SIZE, position);
    position -= toRead;
    const buffer = Buffer.allocUnsafe(toRead);
    const bytesRead = readSync(fd, buffer, 0, toRead, position);
    if (bytesRead <= 0) {
      break;
    }

    let startOffset = 0;
    let reachedTarget = false;
    for (let i = bytesRead - 1; i >= 0; i--) {
      if (buffer[i] !== NEWLINE_BYTE) {
        seenNonNewline = true;
        continue;
      }
      if (!seenNonNewline) {
        continue;
      }
      nonEmptyLines++;
      seenNonNewline = false;
      if (nonEmptyLines === targetLines) {
        startOffset = i + 1;
        reachedTarget = true;
        break;
      }
    }

    const slice =
      startOffset === 0 && bytesRead === toRead ? buffer : buffer.subarray(startOffset, bytesRead);
    if (slice.length > 0) {
      chunks.push(slice);
      totalBytes += slice.length;
    }

    if (reachedTarget) {
      break;
    }
  }

  if (totalBytes === 0) {
    return Buffer.alloc(0);
  }
  if (chunks.length === 1) {
    return chunks[0];
  }
  const combined = Buffer.allocUnsafe(totalBytes);
  let offset = 0;
  for (let i = chunks.length - 1; i >= 0; i--) {
    const chunk = chunks[i];
    chunk.copy(combined, offset);
    offset += chunk.length;
  }
  return combined;
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
