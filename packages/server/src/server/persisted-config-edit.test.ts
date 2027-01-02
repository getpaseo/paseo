import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import {
  editPersistedConfig,
  getPersistedConfigValue,
  readPersistedConfig,
} from "./persisted-config.js";
import { parseMainListenTarget } from "./listeners.js";

test("configuration edits validate before writing and preserve unrelated settings", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-config-edit-"));
  const home = path.join(root, "home");
  try {
    expect(readPersistedConfig(home)).toEqual({});
    expect(existsSync(home)).toBe(false);
    for (const field of [
      "unknown",
      "daemon.missing",
      "daemon.__proto__.listen",
      "daemon.auth.password",
    ]) {
      expect(() => editPersistedConfig(home, field, { value: "value" })).toThrow();
      expect(existsSync(home)).toBe(false);
    }
    editPersistedConfig(home, "daemon.listen", { value: "127.0.0.1:12345" });
    editPersistedConfig(home, "features.webUi.enabled", { value: true });
    const before = await readFile(path.join(home, "config.json"), "utf8");
    expect(() =>
      editPersistedConfig(home, "daemon.listen", { value: "127.0.0.1:6799,192.168.0.106" }),
    ).toThrow("Invalid listen string: 192.168.0.106");
    expect(() => editPersistedConfig(home, "daemon", { value: { listen: "localhost" } })).toThrow(
      "Invalid listen string: localhost",
    );
    expect(() => editPersistedConfig(home, "features.webUi.enabled", { value: "true" })).toThrow();
    expect(() =>
      editPersistedConfig(home, "daemon", { value: { auth: { password: "plaintext" } } }),
    ).toThrow(/set-password/);
    expect(await readFile(path.join(home, "config.json"), "utf8")).toBe(before);
    editPersistedConfig(home, "features.webUi.enabled", { unset: true });
    const edited = readPersistedConfig(home);
    expect(getPersistedConfigValue(edited, "features.webUi.enabled")).toBeUndefined();
    expect(edited.daemon?.listen).toBe("127.0.0.1:12345");
    await writeFile(path.join(home, "config.json"), "invalid json");
    expect(() => editPersistedConfig(home, "daemon.listen", { value: "12345" })).toThrow();
    expect(await readFile(path.join(home, "config.json"), "utf8")).toBe("invalid json");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("configuration paths edit fields inside speech provider variants", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-speech-edit-"));
  try {
    editPersistedConfig(home, "features.voiceMode.stt", { value: { provider: "openai" } });
    editPersistedConfig(home, "features.voiceMode.stt.apiKey", { value: "site-secret" });
    const config = readPersistedConfig(home);
    expect(getPersistedConfigValue(config, "features.voiceMode.stt.apiKey")).toBe("site-secret");
    editPersistedConfig(home, "features.voiceMode.stt.apiKey", { unset: true });
    expect(
      getPersistedConfigValue(readPersistedConfig(home), "features.voiceMode.stt.apiKey"),
    ).toBeUndefined();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("daemon.listen edits match the startup parser across valid, invalid, and repair flows", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-listen-"));
  try {
    for (const [valid, target] of [
      ["127.0.0.1:6799", { type: "tcp", host: "127.0.0.1", port: 6799 }],
      ["127.0.0.1:6799,192.168.0.106:6767", { type: "tcp", host: "127.0.0.1", port: 6799 }],
      ["[::1]:6767", { type: "tcp", host: "::1", port: 6767 }],
      ["/tmp/paseo.sock", { type: "socket", path: "/tmp/paseo.sock" }],
      ["unix:///tmp/paseo.sock", { type: "socket", path: "/tmp/paseo.sock" }],
      ["localhost:80oops", { type: "tcp", host: "localhost", port: 80 }],
    ] as const) {
      editPersistedConfig(home, "daemon.listen", { value: valid });
      expect(readPersistedConfig(home).daemon?.listen).toBe(valid);
      expect(parseMainListenTarget(valid)).toEqual(target);
    }

    editPersistedConfig(home, "daemon.listen", { value: "127.0.0.1:6799" });
    const before = await readFile(path.join(home, "config.json"), "utf8");
    for (const [invalid, expectedError] of [
      ["192.168.0.106", "Invalid listen string: 192.168.0.106"],
      ["127.0.0.1:6799,192.168.0.106", "Invalid listen string: 192.168.0.106"],
      ["127.0.0.1:6799,192.168.0.106:0", "Invalid extra TCP listen address: 192.168.0.106:0"],
      [
        "127.0.0.1:6799,192.168.0.106:65536",
        "Invalid extra TCP listen address: 192.168.0.106:65536",
      ],
    ] as const) {
      expect(() => parseMainListenTarget(invalid)).toThrow(expectedError);
      expect(() => editPersistedConfig(home, "daemon.listen", { value: invalid })).toThrow(
        expectedError,
      );
      expect(() => editPersistedConfig(home, "daemon", { value: { listen: invalid } })).toThrow(
        expectedError,
      );
      expect(await readFile(path.join(home, "config.json"), "utf8")).toBe(before);
    }

    await writeFile(
      path.join(home, "config.json"),
      JSON.stringify({ daemon: { listen: "127.0.0.1:6799,192.168.0.106" } }),
    );
    editPersistedConfig(home, "daemon.listen", { value: "127.0.0.1:6799,192.168.0.106:6767" });
    expect(readPersistedConfig(home).daemon?.listen).toBe("127.0.0.1:6799,192.168.0.106:6767");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
