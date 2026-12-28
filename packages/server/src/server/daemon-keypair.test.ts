import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";

import {
  daemonKeyFingerprint,
  isDaemonKeyFingerprint,
  loadOrCreateDaemonKeyPair,
} from "./daemon-keypair.js";
import { PRIVATE_FILE_MODE } from "./private-files.js";

const MODE_MASK = 0o777;
const PERMISSIVE_FILE_MODE = 0o644;

function createTempHome(): string {
  return mkdtempSync(path.join(tmpdir(), "paseo-keypair-"));
}

function modeOf(filePath: string): number {
  return statSync(filePath).mode & MODE_MASK;
}

describe.skipIf(process.platform === "win32")("daemon keypair file permissions", () => {
  test("creates daemon-keypair.json with private permissions", async () => {
    const home = createTempHome();
    try {
      await loadOrCreateDaemonKeyPair(home);

      expect(modeOf(path.join(home, "daemon-keypair.json"))).toBe(PRIVATE_FILE_MODE);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("repairs existing daemon-keypair.json permissions when loading", async () => {
    const home = createTempHome();
    const keypairPath = path.join(home, "daemon-keypair.json");
    try {
      const created = await loadOrCreateDaemonKeyPair(home);
      chmodSync(keypairPath, PERMISSIVE_FILE_MODE);

      const loaded = await loadOrCreateDaemonKeyPair(home);

      expect(loaded.publicKeyB64).toBe(created.publicKeyB64);
      expect(modeOf(keypairPath)).toBe(PRIVATE_FILE_MODE);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("daemonKeyFingerprint", () => {
  test("computes a deterministic sha256 fingerprint distinct from the raw key", async () => {
    const homeA = createTempHome();
    const homeB = createTempHome();
    try {
      const a = await loadOrCreateDaemonKeyPair(homeA);
      const b = await loadOrCreateDaemonKeyPair(homeB);
      const fpA1 = daemonKeyFingerprint(a.publicKeyB64);
      const fpA2 = daemonKeyFingerprint(a.publicKeyB64);
      const fpB = daemonKeyFingerprint(b.publicKeyB64);

      expect(fpA1).toBe(fpA2);
      expect(fpA1).not.toBe(a.publicKeyB64);
      expect(fpA1).not.toBe(fpB);
      expect(isDaemonKeyFingerprint(fpA1)).toBe(true);
      expect(isDaemonKeyFingerprint(a.publicKeyB64)).toBe(false);
    } finally {
      rmSync(homeA, { recursive: true, force: true });
      rmSync(homeB, { recursive: true, force: true });
    }
  });
});
