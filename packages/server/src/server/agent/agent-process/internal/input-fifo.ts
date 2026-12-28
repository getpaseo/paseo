import type { FileHandle } from "node:fs/promises";
import { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { callbackify } from "node:util";
import { closeAll, type ProcessFiles } from "./process-files.js";

const RETRY_MIN_MS = 1;
const RETRY_MAX_MS = 50;

export interface InputFifoOptions {
  handle: FileHandle;
  files: ProcessFiles;
  onWritten: (chunk: Buffer) => void;
  /** The process holds its input open itself, so ending the stream cannot reach it as EOF. */
  onEnd: () => void;
}

/**
 * Writes to a process that reads its input from a FIFO. State saved before a write is on disk
 * before the process can read what was written.
 */
export class InputFifo extends Writable {
  constructor(private readonly options: InputFifoOptions) {
    super({ decodeStrings: true });
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.deliver(chunk, callback);
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.options.onEnd();
    callback();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    void closeAll([this.options.handle]);
    callback(error);
  }

  private readonly deliver = callbackify(async (chunk: Buffer): Promise<void> => {
    const { files } = this.options;
    await files.beginInput();
    await files.saved();
    await this.writeAll(chunk);
    this.options.onWritten(chunk);
    await files.endInput();
  });

  private async writeAll(chunk: Buffer): Promise<void> {
    let offset = 0;
    let delayMs = RETRY_MIN_MS;
    while (offset < chunk.length) {
      if (this.destroyed) throw new Error("The agent process input is closed");
      const written = await this.tryWrite(chunk, offset);
      if (written > 0) {
        offset += written;
        delayMs = RETRY_MIN_MS;
        continue;
      }
      await sleep(delayMs);
      delayMs = Math.min(delayMs * 2, RETRY_MAX_MS);
    }
  }

  /** The bytes the process's input had room for. */
  private async tryWrite(chunk: Buffer, offset: number): Promise<number> {
    try {
      const { bytesWritten } = await this.options.handle.write(
        chunk,
        offset,
        chunk.length - offset,
        null,
      );
      return bytesWritten;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EAGAIN") return 0;
      throw error;
    }
  }
}
