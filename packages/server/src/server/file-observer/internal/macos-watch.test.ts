import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createMacWatch } from "./macos-watch.js";

test.runIf(process.platform === "darwin")(
  "a missing directory reports ENOENT while a second watch starts",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-mac-watch-"));
    const watch = createMacWatch();
    const missing = watch(join(root, "missing"), vi.fn());
    const valid = watch(root, vi.fn());
    try {
      await expect(missing.ready).rejects.toMatchObject({ code: "ENOENT" });
      await missing.close();
      await expect(valid.ready).resolves.toBeUndefined();
    } finally {
      await Promise.all([missing.close(), valid.close()]);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.runIf(process.platform === "darwin")(
  "closing twice during startup waits for the same cleanup",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-mac-watch-"));
    const watch = createMacWatch();
    const receive = vi.fn();
    const pending = watch(root, receive);
    try {
      const closed = pending.close();
      expect(pending.close()).toBe(closed);
      await Promise.all([pending.ready, closed]);
      expect(receive).not.toHaveBeenCalled();
    } finally {
      await pending.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
