import {
  createPty,
  type PtyBackend,
  type PtyExit,
  type PtySpawnRequest,
} from "../internal/lifecycle.js";

export interface InMemoryPtyHandle {
  readonly request: PtySpawnRequest;
  readonly written: string[];
  readonly resizes: Array<{ cols: number; rows: number }>;
  readonly hangUpCount: number;
  readonly forcePids: number[];
  readonly isAlive: boolean;
  readonly pid: number | null;
  readonly cols: number;
  readonly rows: number;
  /** Marks the process as started with a positive pid and resolves `pty.started`. */
  start(pid?: number): void;
  /** Emits output bytes from the simulated program. */
  emitOutput(data: string): void;
  /** Ends the simulated program and emits `onExit`. */
  emitExit(exit?: Partial<PtyExit>): void;
  /** Configures a callback invoked whenever `pty.write(data)` runs. */
  onWrite(listener: (data: string) => void): void;
  /** Configures a callback invoked whenever `pty.resize(cols, rows)` runs. */
  onResize(listener: (cols: number, rows: number) => void): void;
  /** Configures a callback invoked when `hangUp()` reaches the driver. */
  onHangUp(listener: () => void): void;
  /** Configures a callback invoked when `force(pid)` reaches the driver. */
  onForce(listener: (pid: number) => void | Promise<void>): void;
  /** Makes subsequent `resize()` calls throw (simulating a resize racing exit). */
  setResizeError(error: Error | null): void;
}

export interface CreateInMemoryPtyBackendOptions {
  keepsOwnScreen?: boolean;
  forceFirst?: boolean;
  /**
   * When true (default), spawned handles start automatically with an allocated positive pid.
   * Set to false to hold `pid === null` until `handle.start(pid)` is called (for slow-start tests).
   */
  autoStart?: boolean;
  /**
   * Default behavior when `hangUp()` reaches the driver and no custom `onHangUp` is installed:
   * when true (default), exits cleanly with `{ exitCode: 0, signal: 1 }`.
   */
  exitOnHangUp?: boolean;
  /**
   * Default behavior when `force(pid)` reaches the driver and no custom `onForce` is installed:
   * when true (default), exits with `{ exitCode: 0, signal: 9 }`.
   */
  exitOnForce?: boolean;
  /** Optional hook invoked during `spawn()` before returning the handle. */
  onSpawn?: (handle: InMemoryPtyHandle) => void;
}

export interface InMemoryPtyBackend extends PtyBackend {
  readonly spawns: readonly InMemoryPtyHandle[];
  lastSpawn(): InMemoryPtyHandle;
  isPidAlive(pid: number): boolean;
}

export function createInMemoryPtyBackend(
  options: CreateInMemoryPtyBackendOptions = {},
): InMemoryPtyBackend {
  const keepsOwnScreen = options.keepsOwnScreen ?? false;
  const forceFirst = options.forceFirst ?? keepsOwnScreen;
  const autoStart = options.autoStart ?? true;
  const exitOnHangUp = options.exitOnHangUp ?? true;
  const exitOnForce = options.exitOnForce ?? true;
  const spawns: InMemoryPtyHandle[] = [];
  const alivePids = new Set<number>();
  let nextPid = 10_000;

  return {
    keepsOwnScreen,
    spawns,
    lastSpawn() {
      const last = spawns[spawns.length - 1];
      if (!last) {
        throw new Error("No in-memory PTY has been spawned yet");
      }
      return last;
    },
    isPidAlive(pid) {
      return alivePids.has(pid);
    },
    spawn(request) {
      return createPty(request, (events) => {
        let currentPid: number | null = null;
        let currentCols = request.cols;
        let currentRows = request.rows;
        let alive = true;
        let hangUpCount = 0;
        let resizeError: Error | null = null;
        const written: string[] = [];
        const resizes: Array<{ cols: number; rows: number }> = [];
        const forcePids: number[] = [];

        let writeListener: ((data: string) => void) | null = null;
        let resizeListener: ((cols: number, rows: number) => void) | null = null;
        let hangUpListener: (() => void) | null = null;
        let forceListener: ((pid: number) => void | Promise<void>) | null = null;

        let startedSettled = false;
        let resolveStarted!: () => void;
        const started = new Promise<void>((resolve) => {
          resolveStarted = resolve;
        });

        function settleStarted(): void {
          if (startedSettled) return;
          startedSettled = true;
          resolveStarted();
        }

        function start(pid?: number): void {
          if (!alive || currentPid !== null) {
            return;
          }
          const assigned = pid ?? nextPid++;
          currentPid = assigned;
          alivePids.add(assigned);
          settleStarted();
        }

        function emitOutput(data: string): void {
          events.output(data);
        }

        function emitExit(exit: Partial<PtyExit> = {}): void {
          if (!alive) {
            return;
          }
          alive = false;
          if (currentPid !== null) {
            alivePids.delete(currentPid);
          }
          settleStarted();
          events.exit({
            exitCode: exit.exitCode === undefined ? 0 : exit.exitCode,
            signal: exit.signal === undefined ? null : exit.signal,
          });
        }

        const handle: InMemoryPtyHandle = {
          request,
          written,
          resizes,
          get hangUpCount() {
            return hangUpCount;
          },
          forcePids,
          get isAlive() {
            return alive;
          },
          get pid() {
            return currentPid;
          },
          get cols() {
            return currentCols;
          },
          get rows() {
            return currentRows;
          },
          start,
          emitOutput,
          emitExit,
          onWrite(listener) {
            writeListener = listener;
          },
          onResize(listener) {
            resizeListener = listener;
          },
          onHangUp(listener) {
            hangUpListener = listener;
          },
          onForce(listener) {
            forceListener = listener;
          },
          setResizeError(error) {
            resizeError = error;
          },
        };

        if (autoStart) {
          start();
        }

        spawns.push(handle);
        options.onSpawn?.(handle);

        return {
          pid: () => currentPid,
          started,
          forceFirst,
          write(data) {
            written.push(data);
            writeListener?.(data);
          },
          resize(cols, rows) {
            if (resizeError) {
              throw resizeError;
            }
            currentCols = cols;
            currentRows = rows;
            resizes.push({ cols, rows });
            resizeListener?.(cols, rows);
          },
          hangUp() {
            hangUpCount += 1;
            if (hangUpListener) {
              hangUpListener();
              return;
            }
            if (exitOnHangUp) {
              queueMicrotask(() => emitExit({ exitCode: 0, signal: 1 }));
            }
          },
          async force(pid) {
            forcePids.push(pid);
            if (forceListener) {
              await forceListener(pid);
              return;
            }
            if (exitOnForce) {
              emitExit({ exitCode: 0, signal: 9 });
            }
          },
        };
      });
    },
  };
}
