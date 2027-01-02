import type net from "node:net";
import os from "node:os";
import { Readable, Writable } from "node:stream";

interface QueuedWrite {
  readonly chunk: Buffer;
  readonly callback: (error?: Error | null) => void;
}

function createEpipeError(): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error("write EPIPE");
  error.code = "EPIPE";
  error.errno = -os.constants.errno.EPIPE;
  error.syscall = "write";
  return error;
}

/**
 * Synchronous `Writable` facade for a proxied child's `stdin`.
 * Queues writes with natural `Writable` `highWaterMark` backpressure until the
 * direct Unix domain socket arrives from the helper, then forwards directly.
 */
export class DeferredWritable extends Writable {
  private socket: net.Socket | null = null;
  private readonly queuedWrites: QueuedWrite[] = [];
  private pendingFinal: ((error?: Error | null) => void) | null = null;
  private isClosed = false;

  attach(socket: net.Socket, isRefed: boolean): void {
    if (this.destroyed || this.isClosed) {
      socket.destroy();
      return;
    }

    this.socket = socket;
    if (!isRefed) {
      socket.unref();
    }

    socket.on("error", (error: NodeJS.ErrnoException) => {
      // A real OS stdin pipe is write-only and never emits read errors. On Linux,
      // the proxied full-duplex Unix domain socket emits `read ECONNRESET` when
      // the child exits with unread stdin bytes; suppress it so callers see child
      // exit/stderr instead of a spurious read reset.
      if (error.syscall === "read" && (error.code === "ECONNRESET" || error.code === "EPIPE")) {
        this.isClosed = true;
        this.socket = null;
        return;
      }
      if (!this.destroyed) {
        this.destroy(error);
      }
    });

    socket.on("close", () => {
      this.isClosed = true;
      this.socket = null;
      if (!this.destroyed) {
        this.destroy();
      }
    });

    const queued = this.queuedWrites.splice(0, this.queuedWrites.length);
    for (const item of queued) {
      socket.write(item.chunk, item.callback);
    }

    if (this.pendingFinal) {
      const finalCallback = this.pendingFinal;
      this.pendingFinal = null;
      socket.end(finalCallback);
    }
  }

  setRefed(isRefed: boolean): void {
    if (!this.socket || this.socket.destroyed) {
      return;
    }
    if (isRefed) {
      this.socket.ref();
    } else {
      this.socket.unref();
    }
  }

  closeSilently(): void {
    this.isClosed = true;
    this.queuedWrites.length = 0;
    this.pendingFinal = null;
    if (!this.destroyed) {
      this.destroy();
    }
  }

  override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
    if (this.socket) {
      this.socket.write(buffer, callback);
      return;
    }
    if (this.isClosed) {
      callback(createEpipeError());
      return;
    }
    this.queuedWrites.push({ chunk: buffer, callback });
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (this.socket) {
      this.socket.end(callback);
      return;
    }
    if (this.isClosed) {
      callback();
      return;
    }
    this.pendingFinal = callback;
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.isClosed = true;
    this.queuedWrites.length = 0;
    this.pendingFinal = null;
    if (this.socket) {
      const socket = this.socket;
      this.socket = null;
      socket.destroy();
    }
    callback(error);
  }
}

/**
 * Synchronous `Readable` facade for a proxied child's `stdout` or `stderr`.
 * Bridges chunks directly from the accepted Unix domain socket with lossless
 * pause/resume backpressure and full `Buffer` / `setEncoding` / `Readable.toWeb` support.
 */
export class DeferredReadable extends Readable {
  private socket: net.Socket | null = null;
  private isActivated = false;
  private isEnded = false;

  attach(socket: net.Socket, isRefed: boolean): void {
    if (this.destroyed || this.isEnded) {
      socket.destroy();
      return;
    }

    this.socket = socket;
    socket.pause();
    if (!isRefed) {
      socket.unref();
    }

    if (this.isActivated) {
      this.wireSocket(socket);
    } else {
      // Absorb transient errors while paused awaiting the IPC "spawned" frame.
      socket.on("error", this.onStagedSocketError);
    }
  }

  activate(): void {
    if (this.isActivated) {
      return;
    }
    this.isActivated = true;
    if (this.socket && !this.destroyed && !this.isEnded) {
      this.socket.off("error", this.onStagedSocketError);
      this.wireSocket(this.socket);
    }
  }

  setRefed(isRefed: boolean): void {
    if (!this.socket || this.socket.destroyed) {
      return;
    }
    if (isRefed) {
      this.socket.ref();
    } else {
      this.socket.unref();
    }
  }

  endSilently(): void {
    if (this.socket) {
      const socket = this.socket;
      this.socket = null;
      socket.off("error", this.onStagedSocketError);
      socket.destroy();
    }
    if (!this.isEnded) {
      this.isEnded = true;
      if (!this.destroyed) {
        this.push(null);
      }
    }
    this.flushIfUnconsumed();
  }

  flushIfUnconsumed(): void {
    if (
      !this.destroyed &&
      this.readableFlowing === null &&
      this.listenerCount("data") === 0 &&
      this.listenerCount("readable") === 0
    ) {
      this.resume();
    }
  }

  override _read(): void {
    if (this.isActivated && this.socket && !this.socket.destroyed && !this.isEnded) {
      this.socket.resume();
    }
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.isEnded = true;
    if (this.socket) {
      const socket = this.socket;
      this.socket = null;
      socket.off("error", this.onStagedSocketError);
      socket.destroy();
    }
    callback(error);
  }

  private readonly onStagedSocketError = (error: NodeJS.ErrnoException): void => {
    if (error.code === "ECONNRESET" || error.code === "EPIPE") {
      return;
    }
    if (!this.destroyed) {
      this.destroy(error);
    }
  };

  private wireSocket(socket: net.Socket): void {
    const finish = (): void => {
      if (this.isEnded) {
        return;
      }
      this.isEnded = true;
      if (!this.destroyed) {
        this.push(null);
      }
    };

    socket.on("data", (chunk: Buffer) => {
      if (this.destroyed || this.isEnded) {
        socket.destroy();
        return;
      }
      if (!this.push(chunk)) {
        socket.pause();
      }
    });

    socket.on("end", finish);
    socket.on("close", finish);

    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNRESET" || error.code === "EPIPE") {
        finish();
        return;
      }
      if (!this.destroyed) {
        this.destroy(error);
      }
    });

    if (socket.readableEnded || socket.destroyed) {
      finish();
    } else {
      socket.resume();
    }
  }
}
