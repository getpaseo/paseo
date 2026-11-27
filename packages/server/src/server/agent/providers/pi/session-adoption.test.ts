import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";

import {
  adoptSessionFile,
  encodeSessionDirName,
  resolveAgentDir,
  resolveAgentSessionsDir,
} from "./session-adoption.js";

const SESSION_ID = "01a210f5-1228-7097-ba1d-0d555888d016";

async function tempRoot(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeSession(filePath: string, sessionId = SESSION_ID): Promise<string> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const header = {
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: "2026-11-25T04:27:06.152Z",
    cwd: "/Users/liuyuan/my-RTR",
  };
  const message = {
    type: "message",
    id: "a2398257",
    timestamp: "2026-11-27T03:03:44.479Z",
    message: { role: "user", content: [{ type: "text", text: "reply exactly ok" }] },
  };
  await writeFile(filePath, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`, "utf8");
  return filePath;
}

test("encodes the session directory the way the engine does", () => {
  expect(encodeSessionDirName("/Users/liuyuan/my-RTR")).toBe("--Users-liuyuan-my-RTR--");
  expect(encodeSessionDirName("/tmp")).toBe("--tmp--");
});

test("honours the agent directory overrides, most specific first", () => {
  expect(resolveAgentDir({ LUX_CODING_AGENT_DIR: "/custom/lux" }, "/home/x")).toBe("/custom/lux");
  expect(
    resolveAgentDir(
      { LUX_CODING_AGENT_DIR: "/custom/lux", PI_CODING_AGENT_DIR: "/custom/pi" },
      "/home/x",
    ),
  ).toBe("/custom/lux");
  expect(resolveAgentDir({ PI_CODING_AGENT_DIR: "/custom/pi" }, "/home/x")).toBe("/custom/pi");
  expect(resolveAgentDir({}, "/home/x")).toBe(path.join("/home/x", ".lux", "agent"));
  expect(resolveAgentSessionsDir({}, "/home/x")).toBe(
    path.join("/home/x", ".lux", "agent", "sessions"),
  );
});

test("copies a session from the upstream directory and leaves the original alone", async () => {
  const home = await tempRoot("lux-adopt-home-");
  const upstream = path.join(home, ".pi", "agent", "sessions", "--Users-liuyuan-my-RTR--");
  const sessionFile = await writeSession(path.join(upstream, "2026-11-25T04-27-06-152Z_x.jsonl"));
  const before = await stat(sessionFile);
  const beforeContent = await readFile(sessionFile, "utf8");

  const result = await adoptSessionFile({
    sessionFile,
    cwd: "/Users/liuyuan/my-RTR",
    env: {},
    homeDir: home,
  });

  expect(result.adopted).toBe(true);
  expect(result.path).toBe(
    path.join(
      home,
      ".lux",
      "agent",
      "sessions",
      "--Users-liuyuan-my-RTR--",
      "2026-11-25T04-27-06-152Z_x.jsonl",
    ),
  );
  expect(await readFile(result.path, "utf8")).toBe(beforeContent);

  // The original is not rewritten, moved, or removed.
  const after = await stat(sessionFile);
  expect(after.mtimeMs).toBe(before.mtimeMs);
  expect(await readFile(sessionFile, "utf8")).toBe(beforeContent);
});

test("leaves a session that already lives in our directory untouched", async () => {
  const home = await tempRoot("lux-adopt-own-");
  const sessionFile = await writeSession(
    path.join(home, ".lux", "agent", "sessions", "--Users-liuyuan-my-RTR--", "own.jsonl"),
  );

  const result = await adoptSessionFile({
    sessionFile,
    cwd: "/Users/liuyuan/my-RTR",
    env: {},
    homeDir: home,
  });

  expect(result).toEqual({ path: sessionFile, adopted: false });
  expect(await readdir(path.dirname(sessionFile))).toEqual(["own.jsonl"]);
});

test("adopting the same session twice converges on the same copy", async () => {
  const home = await tempRoot("lux-adopt-idem-");
  const sessionFile = await writeSession(
    path.join(home, ".pi", "agent", "sessions", "--Users-liuyuan-my-RTR--", "session.jsonl"),
  );

  const first = await adoptSessionFile({
    sessionFile,
    cwd: "/Users/liuyuan/my-RTR",
    env: {},
    homeDir: home,
  });
  const second = await adoptSessionFile({
    sessionFile,
    cwd: "/Users/liuyuan/my-RTR",
    env: {},
    homeDir: home,
  });

  expect(second.path).toBe(first.path);
  expect(second.adopted).toBe(true);
  const copies = await readdir(path.dirname(first.path));
  expect(copies).toEqual(["session.jsonl"]);
});

test("does not overwrite a different session that happens to share the file name", async () => {
  const home = await tempRoot("lux-adopt-collide-");
  const targetDir = path.join(home, ".lux", "agent", "sessions", "--Users-liuyuan-my-RTR--");
  await writeSession(path.join(targetDir, "session.jsonl"), "aaaaaaaa-0000-0000-0000-000000000000");
  const sessionFile = await writeSession(
    path.join(home, ".pi", "agent", "sessions", "--Users-liuyuan-my-RTR--", "session.jsonl"),
  );

  const result = await adoptSessionFile({
    sessionFile,
    cwd: "/Users/liuyuan/my-RTR",
    env: {},
    homeDir: home,
  });

  expect(result.adopted).toBe(true);
  expect(result.path).toBe(path.join(targetDir, "session-adopted-2.jsonl"));
  const original = await readFile(path.join(targetDir, "session.jsonl"), "utf8");
  expect(original).toContain("aaaaaaaa-0000-0000-0000-000000000000");
});

test("resumes in place when the session lives somewhere we did not put it", async () => {
  const home = await tempRoot("lux-adopt-elsewhere-");
  const elsewhere = path.join(home, "tmp-import", "session.jsonl");
  await writeSession(elsewhere);

  const result = await adoptSessionFile({
    sessionFile: elsewhere,
    cwd: "/tmp/proj",
    env: {},
    homeDir: home,
  });

  expect(result).toEqual({ path: elsewhere, adopted: false });
  expect(await readdir(path.join(home, ".lux", "agent", "sessions")).catch(() => [])).toEqual([]);
});

test("treats an overridden PI_CODING_AGENT_DIR as the upstream directory", async () => {
  const home = await tempRoot("lux-adopt-override-");
  const upstreamDir = path.join(home, "custom-pi");
  const ownDir = path.join(home, "custom-lux");
  const sessionFile = await writeSession(
    path.join(upstreamDir, "sessions", "--Users-liuyuan-my-RTR--", "session.jsonl"),
  );

  const result = await adoptSessionFile({
    sessionFile,
    cwd: "/Users/liuyuan/my-RTR",
    env: { LUX_CODING_AGENT_DIR: ownDir, PI_CODING_AGENT_DIR: upstreamDir },
    homeDir: home,
  });

  expect(result.adopted).toBe(true);
  expect(result.path).toBe(
    path.join(ownDir, "sessions", "--Users-liuyuan-my-RTR--", "session.jsonl"),
  );
});

test("adopts nothing when the upstream and our agent directory are the same", async () => {
  const home = await tempRoot("lux-adopt-shared-");
  const shared = path.join(home, "shared-agent");
  const sessionFile = await writeSession(
    path.join(shared, "sessions", "--Users-liuyuan-my-RTR--", "session.jsonl"),
  );

  const result = await adoptSessionFile({
    sessionFile,
    cwd: "/Users/liuyuan/my-RTR",
    env: { PI_CODING_AGENT_DIR: shared },
    homeDir: home,
  });

  expect(result).toEqual({ path: sessionFile, adopted: false });
});

test("resuming in place when the original session file is gone", async () => {
  const home = await tempRoot("lux-adopt-missing-");
  const missing = path.join(
    home,
    ".pi",
    "agent",
    "sessions",
    "--Users-liuyuan-my-RTR--",
    "gone.jsonl",
  );

  const result = await adoptSessionFile({
    sessionFile: missing,
    cwd: "/Users/liuyuan/my-RTR",
    env: {},
    homeDir: home,
  });

  expect(result).toEqual({ path: missing, adopted: false });
});
