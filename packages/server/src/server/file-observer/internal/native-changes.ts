import { watch } from "node:fs";
import { resolve } from "node:path";
import type { BackendDiagnostics, ObservationBackend, ObservationHost } from "./contracts.js";
import { toError } from "./paths.js";

interface DirectoryWatcher {
  close(): void;
  on(event: "error", listener: (error: Error) => void): unknown;
}

type WatchDirectory = (
  root: string,
  listener: (eventType: string, filename: string | null) => void,
) => DirectoryWatcher;

const watchDirectory: WatchDirectory = (root, listener) =>
  watch(root, { recursive: true }, listener);

/**
 * The platform's recursive watcher passed straight through, with no inventory. Windows and macOS
 * watch a whole tree with one handle at no per-entry cost; the inventory in native-recursive only
 * recovers exact create/delete paths that the platform coalesces or drops, and its size limit
 * exists because it costs memory and scans per entry. A consumer that only re-reads state on
 * change loses nothing without it: a dropped burst still arrives, as an update of the root.
 */
export function createNativeChangesBackend(
  host: ObservationHost,
  observe: WatchDirectory = watchDirectory,
): ObservationBackend {
  return new NativeChangesBackend(host, observe);
}

class NativeChangesBackend implements ObservationBackend {
  private watcher: DirectoryWatcher | null = null;

  constructor(
    private readonly host: ObservationHost,
    private readonly observe: WatchDirectory,
  ) {}

  async start(): Promise<void> {
    const watcher = this.observe(this.host.root, (eventType, filename) => {
      if (!this.host.isActive()) return;
      this.host.metrics.nativeEventCount += 1;
      if (!filename) {
        this.host.metrics.nativePathlessEventCount += 1;
        this.host.queueEvent("update", this.host.root);
        return;
      }
      const path = resolve(this.host.root, filename.toString());
      if (this.host.isIgnored(path)) return;
      if (eventType === "change") this.host.metrics.nativeChangeEventCount += 1;
      else this.host.metrics.nativeRenameEventCount += 1;
      this.host.queueEvent("update", path);
    });
    watcher.on("error", (error) => {
      if (this.host.isActive()) this.host.fail(toError(error));
    });
    this.watcher = watcher;
  }

  // Ignored roots are checked per event, so a new set applies to the next event.
  async updateIgnore(): Promise<void> {}

  async close(): Promise<void> {
    this.watcher?.close();
    this.watcher = null;
  }

  getDiagnostics(): BackendDiagnostics {
    return {
      nativeHandleCount: this.watcher ? 1 : 0,
      nativeTrackedFileCount: 0,
      pendingReconciliationWorkCount: 0,
      pendingClassificationCount: 0,
      reconciliationInFlight: false,
    };
  }
}
