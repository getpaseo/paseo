import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createTempDirSync, removeTempDirSync } from "../../../../test-utils/temp-dir.js";
import path from "node:path";
import { afterEach, describe, test, expect } from "vitest";
import { projectFolderSessionStore } from "./rewind-session-store.js";
describe("Claude project folder session store", () => {
  let root: string | null = null;

  afterEach(() => {
    if (root) removeTempDirSync(root);
    root = null;
  });

  test("a later serialization failure leaves no partial transcript", async () => {
    root = createTempDirSync("claude-rewind-store-");
    const store = projectFolderSessionStore(root, path.join(root, "fork.tmp"));
    const key = { projectKey: "-repo", sessionId: randomUUID() };
    await expect(
      store.append(key, [
        { type: "user", text: "x".repeat(1 << 20) },
        { type: "assistant", value: 1n },
      ]),
    ).rejects.toThrow();
    expect(await store.load(key)).toBeNull();
  });

  test("appends staged entries byte for byte and leaves the source untouched", async () => {
    root = createTempDirSync("claude-rewind-store-");
    const store = projectFolderSessionStore(root, path.join(root, "fork.tmp"));
    const key = { projectKey: "-repo", sessionId: randomUUID() };
    const transcriptPath = path.join(root, `${key.sessionId}.jsonl`);
    const existing = { type: "user", uuid: randomUUID(), message: { content: "already there" } };
    writeFileSync(transcriptPath, `${JSON.stringify(existing)}\n`);
    const entries = Array.from({ length: 4_000 }, (_, index) => ({
      type: "assistant",
      uuid: randomUUID(),
      message: { content: `reply ${index} ✓ ${"x".repeat(1_000)}` },
    }));

    await store.append(key, [existing]);
    await store.append(key, entries);

    expect(readFileSync(path.join(root, "fork.tmp"), "utf8")).toBe(
      [existing, ...entries].map((entry) => `${JSON.stringify(entry)}\n`).join(""),
    );
    expect(await store.load(key)).toEqual([existing]);
  });
});
