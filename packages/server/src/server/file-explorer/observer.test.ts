import { mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FileVersion } from "@getpaseo/protocol/messages";
import { afterEach, describe, expect, test } from "vitest";
import { isPlatform } from "../../test-utils/platform.js";
import { FileObserver, type FileObserverDependencies } from "./observer.js";
import { getExplorerFileVersion } from "./service.js";

interface FileVersionInput {
  cwd: string;
  path: string;
}
type DirectoryIdentityRead = { status: "absent" } | { status: "present"; id: string };

interface WatcherRecord {
  onChange: (filename: string | null) => void;
  onError: () => void;
  closed: boolean;
}

class ObservationControls implements FileObserverDependencies {
  watches = 0;
  closes = 0;
  throwNextWatch = false;
  readonly watcherRecords: WatcherRecord[] = [];
  getFileVersion?: (input: FileVersionInput) => Promise<FileVersion>;
  readDirectoryIdentity?: (directory: string) => Promise<DirectoryIdentityRead>;
  private timeout: (() => void | Promise<void>) | null = null;
  private interval: (() => void | Promise<void>) | null = null;

  watchDirectory(
    _directory: string,
    onChange: (filename: string | null) => void,
    onError: () => void,
  ) {
    if (this.throwNextWatch) {
      this.throwNextWatch = false;
      throw new Error("watch failed");
    }
    this.watches += 1;
    const record: WatcherRecord = { onChange, onError, closed: false };
    this.watcherRecords.push(record);
    return {
      close: () => {
        record.closed = true;
        this.closes += 1;
      },
    };
  }

  setTimeout(callback: () => void | Promise<void>): ReturnType<typeof setTimeout> {
    this.timeout = callback;
    return 1 as ReturnType<typeof setTimeout>;
  }

  clearTimeout(): void {
    this.timeout = null;
  }

  setInterval(callback: () => void | Promise<void>): ReturnType<typeof setInterval> {
    this.interval = callback;
    return 2 as ReturnType<typeof setInterval>;
  }

  clearInterval(): void {
    this.interval = null;
  }

  get hasInterval(): boolean {
    return this.interval !== null;
  }

  signalFileChange(filename: string): void {
    this.latestWatcher()?.onChange(filename);
  }

  async fileChanged(filename: string): Promise<void> {
    this.signalFileChange(filename);
    await this.flushPendingChange();
  }

  async flushPendingChange(): Promise<void> {
    const timeout = this.timeout;
    this.timeout = null;
    await timeout?.();
  }

  emitWatcherError(index = this.watcherRecords.length - 1): void {
    const record = this.watcherRecords[index];
    if (!record) throw new Error(`No watcher at index ${index}`);
    record.onError();
  }

  async tickInterval(): Promise<void> {
    const interval = this.interval;
    if (!interval) throw new Error("No active interval");
    await interval();
  }

  private latestWatcher(): WatcherRecord | undefined {
    return this.watcherRecords[this.watcherRecords.length - 1];
  }
}

function createOneShotReadGate() {
  let armed = false;
  let reached = Promise.withResolvers<void>();
  let released = Promise.withResolvers<void>();

  return {
    arm(): void {
      armed = true;
      reached = Promise.withResolvers<void>();
      released = Promise.withResolvers<void>();
    },
    get reached(): Promise<void> {
      return reached.promise;
    },
    async holdIfArmed(): Promise<void> {
      if (!armed) return;
      armed = false;
      reached.resolve();
      await released.promise;
    },
    release(): void {
      released.resolve();
    },
  };
}

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function workspace() {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-file-observer-"));
  roots.push(root);
  await writeFile(path.join(root, "file.txt"), "one", "utf8");
  return root;
}

describe("FileObserver", () => {
  test("shares one parent watcher and publishes each real version once", async () => {
    const root = await workspace();
    const controls = new ObservationControls();
    const observer = new FileObserver(controls);
    const firstUpdates: string[] = [];
    const secondUpdates: string[] = [];
    const first = await observer.subscribe({ cwd: root, path: "file.txt" }, (version) =>
      firstUpdates.push(version.status),
    );
    const second = await observer.subscribe({ cwd: root, path: "file.txt" }, (version) =>
      secondUpdates.push(version.status),
    );

    await writeFile(path.join(root, "file.txt"), "changed content", "utf8");
    await controls.fileChanged("file.txt");
    await controls.fileChanged("file.txt");

    expect(controls.watches).toBe(1);
    expect(firstUpdates).toEqual(["ready"]);
    expect(secondUpdates).toEqual(["ready"]);
    first.unsubscribe();
    expect(controls.closes).toBe(0);
    second.unsubscribe();
    expect(controls.closes).toBe(1);
  });

  test("reports a pending edit to existing listeners when another listener joins", async () => {
    const root = await workspace();
    const controls = new ObservationControls();
    const observer = new FileObserver(controls);
    const input = { cwd: root, path: "file.txt" };
    const updates: string[] = [];
    const first = await observer.subscribe(input, (version) => updates.push(version.status));

    await unlink(path.join(root, input.path));
    controls.signalFileChange(input.path);
    const newListenerUpdates: string[] = [];
    const second = await observer.subscribe(input, (version) =>
      newListenerUpdates.push(version.status),
    );
    expect(second.initial.status).toBe("missing");

    await controls.flushPendingChange();
    expect(updates).toEqual(["missing"]);
    expect(newListenerUpdates).toEqual([]);

    first.unsubscribe();
    second.unsubscribe();
  });

  test("coalesces concurrent subscriptions onto one watcher", async () => {
    const root = await workspace();
    const controls = new ObservationControls();
    const observer = new FileObserver(controls);

    const [first, second] = await Promise.all([
      observer.subscribe({ cwd: root, path: "file.txt" }, () => undefined),
      observer.subscribe({ cwd: root, path: "file.txt" }, () => undefined),
    ]);

    expect(controls.watches).toBe(1);
    first.unsubscribe();
    second.unsubscribe();
    expect(controls.closes).toBe(1);
  });

  test("keeps an in-flight subscription attached when the existing subscriber unsubscribes first", async () => {
    const root = await workspace();
    await writeFile(path.join(root, "file.txt"), "1", "utf8");
    const controls = new ObservationControls();
    const versionGate = createOneShotReadGate();
    controls.getFileVersion = async (input) => {
      const version = await getExplorerFileVersion({
        root: input.cwd,
        relativePath: input.path,
      });
      await versionGate.holdIfArmed();
      return version;
    };
    const observer = new FileObserver(controls);
    const firstUpdates: FileVersion[] = [];
    const secondUpdates: FileVersion[] = [];
    const first = await observer.subscribe({ cwd: root, path: "file.txt" }, (version) =>
      firstUpdates.push(version),
    );

    versionGate.arm();
    const secondPromise = observer.subscribe({ cwd: root, path: "file.txt" }, (version) =>
      secondUpdates.push(version),
    );
    await versionGate.reached;
    first.unsubscribe();
    await writeFile(path.join(root, "file.txt"), "22", "utf8");
    versionGate.release();
    const second = await secondPromise;

    expect(second.initial).toMatchObject({ status: "ready", size: 2 });
    expect(secondUpdates).toEqual([]);

    await writeFile(path.join(root, "file.txt"), "333", "utf8");
    await controls.fileChanged("file.txt");

    expect(firstUpdates).toEqual([]);
    expect(secondUpdates).toHaveLength(1);
    expect(secondUpdates[0]).toMatchObject({ status: "ready", size: 3 });

    second.unsubscribe();
    second.unsubscribe();
    expect(controls.watcherRecords.every((record) => record.closed)).toBe(true);
    expect(controls.hasInterval).toBe(false);
  });

  test("restarts the watcher from fallback polling after a watcher error on an existing directory", async () => {
    const root = await workspace();
    const controls = new ObservationControls();
    const observer = new FileObserver(controls);
    const updates: string[] = [];
    const subscription = await observer.subscribe({ cwd: root, path: "file.txt" }, (version) =>
      updates.push(version.status),
    );
    expect(controls.watches).toBe(1);
    expect(controls.hasInterval).toBe(false);

    controls.emitWatcherError();
    expect(controls.closes).toBe(1);
    expect(controls.hasInterval).toBe(true);

    await controls.tickInterval();
    expect(controls.hasInterval).toBe(false);
    expect(controls.watches).toBe(2);

    await writeFile(path.join(root, "file.txt"), "changed content", "utf8");
    await controls.fileChanged("file.txt");
    expect(updates).toEqual(["ready"]);

    subscription.unsubscribe();
    expect(controls.closes).toBe(2);
  });

  test("retries starting the watcher from fallback polling after an initial watch failure", async () => {
    const root = await workspace();
    const controls = new ObservationControls();
    controls.throwNextWatch = true;
    const observer = new FileObserver(controls);
    const updates: string[] = [];
    const subscription = await observer.subscribe({ cwd: root, path: "file.txt" }, (version) =>
      updates.push(version.status),
    );
    expect(controls.watches).toBe(0);
    expect(controls.hasInterval).toBe(true);

    await controls.tickInterval();
    expect(controls.hasInterval).toBe(false);
    expect(controls.watches).toBe(1);

    await writeFile(path.join(root, "file.txt"), "changed content", "utf8");
    await controls.fileChanged("file.txt");
    expect(updates).toEqual(["ready"]);
    subscription.unsubscribe();
  });

  test("keeps polling while the directory is absent and restarts the watcher when it returns", async () => {
    const root = await workspace();
    const controls = new ObservationControls();
    const observer = new FileObserver(controls);
    const updates: string[] = [];
    const subscription = await observer.subscribe({ cwd: root, path: "file.txt" }, (version) =>
      updates.push(version.status),
    );

    await rm(root, { recursive: true, force: true });
    controls.emitWatcherError();
    expect(controls.hasInterval).toBe(true);

    await controls.tickInterval();
    expect(controls.hasInterval).toBe(true);
    expect(controls.watches).toBe(1);

    await mkdir(root);
    await writeFile(path.join(root, "file.txt"), "restored", "utf8");
    await controls.tickInterval();
    expect(controls.hasInterval).toBe(false);
    expect(controls.watches).toBe(2);

    await writeFile(path.join(root, "file.txt"), "changed content", "utf8");
    await controls.fileChanged("file.txt");
    expect(updates).toEqual(["missing", "ready", "ready"]);
    subscription.unsubscribe();
  });

  test("ignores a late watcher error from a replaced watcher", async () => {
    const root = await workspace();
    const controls = new ObservationControls();
    const observer = new FileObserver(controls);
    const updates: string[] = [];
    const subscription = await observer.subscribe({ cwd: root, path: "file.txt" }, (version) =>
      updates.push(version.status),
    );
    expect(controls.watcherRecords).toHaveLength(1);

    controls.emitWatcherError(0);
    await controls.tickInterval();
    expect(controls.hasInterval).toBe(false);
    expect(controls.watcherRecords).toHaveLength(2);
    const closesAfterRestart = controls.closes;

    controls.emitWatcherError(0);
    expect(controls.hasInterval).toBe(false);
    expect(controls.watcherRecords[1]?.closed).toBe(false);
    expect(controls.closes).toBe(closesAfterRestart);

    await writeFile(path.join(root, "file.txt"), "changed content", "utf8");
    await controls.fileChanged("file.txt");
    expect(updates).toEqual(["ready"]);

    subscription.unsubscribe();
    expect(controls.watcherRecords[1]?.closed).toBe(true);
  });

  test("retries watcher startup after a failure while the initial directory identity is unknown", async () => {
    const root = await workspace();
    const controls = new ObservationControls();
    const identityGate = createOneShotReadGate();
    controls.readDirectoryIdentity = async () => {
      await identityGate.holdIfArmed();
      return { status: "present", id: "test-directory-identity" };
    };
    const observer = new FileObserver(controls);
    const updates: string[] = [];
    identityGate.arm();
    const subscriptionPromise = observer.subscribe({ cwd: root, path: "file.txt" }, (version) =>
      updates.push(version.status),
    );

    await identityGate.reached;
    controls.emitWatcherError(0);
    expect(controls.hasInterval).toBe(true);
    identityGate.release();
    const subscription = await subscriptionPromise;

    await controls.tickInterval();
    expect(controls.hasInterval).toBe(false);
    expect(controls.watches).toBe(2);

    await writeFile(path.join(root, "file.txt"), "changed content", "utf8");
    await controls.fileChanged("file.txt");
    expect(updates).toEqual(["ready"]);
    subscription.unsubscribe();
  });

  test("publishes shared watcher updates in each subscriber's path coordinates", async () => {
    const root = await workspace();
    const aliasParent = await mkdtemp(path.join(os.tmpdir(), "paseo-file-observer-alias-"));
    roots.push(aliasParent);
    const aliasRoot = path.join(aliasParent, "workspace-link");
    await symlink(root, aliasRoot, "dir");
    const controls = new ObservationControls();
    const observer = new FileObserver(controls);
    const updates: Array<{ cwd: string; path: string }> = [];
    const direct = await observer.subscribe({ cwd: root, path: "file.txt" }, () => undefined);
    const alias = await observer.subscribe({ cwd: aliasRoot, path: "file.txt" }, (version) =>
      updates.push({ cwd: version.cwd, path: version.path }),
    );

    await writeFile(path.join(root, "file.txt"), "changed content", "utf8");
    await controls.fileChanged("file.txt");

    expect(controls.watches).toBe(1);
    expect(updates).toEqual([{ cwd: aliasRoot, path: "file.txt" }]);
    direct.unsubscribe();
    alias.unsubscribe();
  });

  test("publishes deletion without dropping the subscription", async () => {
    const root = await workspace();
    const controls = new ObservationControls();
    const observer = new FileObserver(controls);
    const updates: string[] = [];
    const subscription = await observer.subscribe({ cwd: root, path: "file.txt" }, (version) =>
      updates.push(version.status),
    );

    await unlink(path.join(root, "file.txt"));
    await controls.fileChanged("file.txt");

    expect(updates).toEqual(["missing"]);
    subscription.unsubscribe();
  });

  // POSIX-only: Windows locks an actively watched directory against rename.
  test.skipIf(isPlatform("win32"))(
    "reattaches watcher and publishes updates when the watched directory is renamed and recreated",
    async () => {
      const parent = await mkdtemp(path.join(os.tmpdir(), "paseo-file-observer-replace-"));
      roots.push(parent);
      const root = path.join(parent, "repo");
      const moved = path.join(parent, "repo-old");
      await mkdir(root);
      await writeFile(path.join(root, "file.txt"), "v1", "utf8");

      const observer = new FileObserver();
      let latestVersion: { status: string; size?: number | null } | null = null;
      const subscription = await observer.subscribe({ cwd: root, path: "file.txt" }, (version) => {
        latestVersion = { status: version.status, size: version.size };
      });

      try {
        await rename(root, moved);
        await mkdir(root);
        await writeFile(path.join(root, "file.txt"), "replaced-content", "utf8");

        await expect
          .poll(() => latestVersion, { timeout: 3_000 })
          .toEqual({ status: "ready", size: 16 });

        // Subsequent edits in the recreated directory are also observed by the reattached watcher.
        await writeFile(path.join(root, "file.txt"), "subsequent-edit-in-new-dir", "utf8");
        await expect
          .poll(() => latestVersion, { timeout: 3_000 })
          .toEqual({ status: "ready", size: 26 });
      } finally {
        subscription.unsubscribe();
        observer.dispose();
      }
    },
  );
});
