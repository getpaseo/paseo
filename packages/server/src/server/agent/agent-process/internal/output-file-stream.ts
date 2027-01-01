import { watch, type FSWatcher } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import { closeAll } from "./process-files.js";

const READ_BYTES = 64 * 1024;
const NEWLINE = 0x0a;
const NEWLINE_BUFFER = Buffer.from("\n");
/** Catches writes whose change notification was lost, and all of them where none can be had. */
const POLL_MS = 250;
const UNWATCHED_POLL_MS = 25;

/** What to put in the stream for one line. `end` is the offset just after its newline. */
export type OutputLineRenderer = (line: Buffer, end: number) => Buffer | null;

export interface OutputFileStreamOptions {
  handle: FileHandle;
  path: string;
  start: number;
  /** Called once per complete line, without its newline. Omit to pass the bytes through. */
  renderLine?: OutputLineRenderer;
  /** Emitted once, as a line of its own, after everything before `offset`. */
  boundary?: { offset: number; line: Buffer };
}

/** Follows a file another process appends to until `finish()`, then ends at its last byte. */
export class OutputFileStream extends Readable {
  private readonly handle: FileHandle;
  private readonly watcher: FSWatcher | null;
  private readonly poll: ReturnType<typeof setInterval>;
  private readonly renderLine: OutputLineRenderer | undefined;
  private boundary: OutputFileStreamOptions["boundary"];
  private position: number;
  /** The end of the last complete line taken. */
  private lineEnd: number;
  private partial: Buffer[] = [];
  private wanted = false;
  private finishing = false;
  private pulling = false;
  private pullAgain = false;

  constructor(options: OutputFileStreamOptions) {
    super();
    this.handle = options.handle;
    this.position = options.start;
    this.lineEnd = options.start;
    this.renderLine = options.renderLine;
    this.boundary = options.boundary;
    this.watcher = this.startWatching(options.path);
    this.poll = setInterval(() => this.pull(), this.watcher ? POLL_MS : UNWATCHED_POLL_MS);
  }

  /** The writer is gone: end the stream once what it wrote has been read. */
  finish(): void {
    this.finishing = true;
    this.pull();
  }

  setRefed(refed: boolean): void {
    if (refed) {
      this.poll.ref?.();
      this.watcher?.ref?.();
    } else {
      this.poll.unref?.();
      this.watcher?.unref?.();
    }
  }

  override _read(): void {
    this.wanted = true;
    this.pull();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    clearInterval(this.poll);
    this.watcher?.close();
    void closeAll([this.handle]);
    callback(error);
  }

  private startWatching(path: string): FSWatcher | null {
    try {
      const watcher = watch(path, () => this.pull());
      watcher.on("error", () => watcher.close());
      return watcher;
    } catch {
      return null;
    }
  }

  private pull(): void {
    if (this.pulling) {
      this.pullAgain = true;
      return;
    }
    this.pulling = true;
    this.readAvailable()
      .catch((error: unknown) => {
        if (!this.destroyed) this.destroy(error as Error);
      })
      .finally(() => {
        this.pulling = false;
        if (this.pullAgain) {
          this.pullAgain = false;
          this.pull();
        }
      });
  }

  private async readAvailable(): Promise<void> {
    const chunk = Buffer.allocUnsafe(READ_BYTES);
    while (this.wanted && !this.destroyed) {
      if (this.boundary && this.lineEnd >= this.boundary.offset) {
        this.wanted = this.push(this.takeBoundary());
        continue;
      }
      // Read once more after the writer is gone: an earlier read can have missed its last bytes.
      const { finishing } = this;
      const { bytesRead } = await this.handle.read(chunk, 0, READ_BYTES, this.position);
      if (this.destroyed) return;
      if (bytesRead === 0) {
        if (finishing) this.end();
        return;
      }
      this.position += bytesRead;
      const bytes = Buffer.from(chunk.subarray(0, bytesRead));
      const output = this.renderLine ? this.renderLines(bytes, this.renderLine) : bytes;
      if (output.length > 0) this.wanted = this.push(output);
    }
  }

  private end(): void {
    const rest = Buffer.concat(this.partial);
    this.partial = [];
    this.wanted = false;
    if (rest.length > 0) this.push(rest);
    this.push(null);
  }

  private takeBoundary(): Buffer {
    const line = this.boundary?.line ?? NEWLINE_BUFFER;
    this.boundary = undefined;
    return line;
  }

  private renderLines(bytes: Buffer, renderLine: OutputLineRenderer): Buffer {
    const output: Buffer[] = [];
    let from = 0;
    for (;;) {
      const newline = bytes.indexOf(NEWLINE, from);
      if (newline < 0) break;
      const tail = bytes.subarray(from, newline);
      const line = this.partial.length > 0 ? Buffer.concat([...this.partial, tail]) : tail;
      this.partial = [];
      from = newline + 1;
      if (this.boundary && this.lineEnd >= this.boundary.offset) output.push(this.takeBoundary());
      this.lineEnd += line.length + 1;
      const rendered = renderLine(line, this.lineEnd);
      if (rendered) output.push(rendered, NEWLINE_BUFFER);
    }
    if (from < bytes.length) this.partial.push(bytes.subarray(from));
    return Buffer.concat(output);
  }
}
