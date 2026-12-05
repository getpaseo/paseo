import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { errorMonitor, once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describe, expect, test, vi } from "vitest";

import { CapturedProcessDescendants, readPosixProcessTable } from "../../../../utils/tree-kill.js";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import {
  createCodexAppServerChildProcess,
  createFakeCodexAppServer,
} from "./test-utils/fake-app-server.js";
import { CodexAppServerClient, CodexAppServerExitError } from "./app-server-transport.js";

describe("Codex app-server transport", () => {
  test.skipIf(process.platform === "win32")(
    "keeps the provider exit diagnostic when initialization hits a closed stdin",
    async () => {
      const child = spawn(
        process.execPath,
        [
          "-e",
          [
            'process.on("message", () => process.exit(86));',
            'require("node:fs").closeSync(0);',
            'process.stdout.write("ready");',
          ].join("\n"),
        ],
        { stdio: ["pipe", "pipe", "pipe", "ipc"] },
      );
      const client = new CodexAppServerClient(child, createTestLogger());
      try {
        await once(child.stdout, "data");
        // errorMonitor observes EPIPE without handling it on the transport's behalf.
        child.stdin.once(errorMonitor, () => child.send("exit"));
        await expect(client.request("initialize", {}, 2_000)).rejects.toMatchObject({
          name: "CodexAppServerExitError",
          exitCode: 86,
        });
      } finally {
        await client.dispose();
      }
    },
  );

  test("closes an active transport once when stdin fails before the child exits", async () => {
    const child = createCodexAppServerChildProcess();
    const client = new CodexAppServerClient(child, createTestLogger());
    const terminated = vi.fn();
    client.setUnexpectedTerminationHandler(terminated);
    const failure = new Error("write EPIPE");
    const first = expect(client.request("thread/read", {})).rejects.toBe(failure);
    const second = expect(client.request("thread/loaded/list", {})).rejects.toBe(failure);
    child.stdin.emit("error", failure);
    child.stdin.emit("error", failure);
    await Promise.all([first, second]);
    expect(client.hasPendingRequests()).toBe(false);
    expect(terminated).toHaveBeenCalledExactlyOnceWith(failure);
    await expect(client.request("thread/read", {})).rejects.toThrow("client is closed");
  });

  test("classifies startup diagnostics delivered after the child exits", async () => {
    const child = createCodexAppServerChildProcess();
    const client = new CodexAppServerClient(child, createTestLogger());
    const request = client.request("initialize", {});
    const result = expect(request).rejects.toMatchObject({
      name: "CodexAppServerExitError",
      reason: "sqlite_state_initialization",
      stderr: "failed to initialize sqlite state runtime",
    });
    child.exitCode = 1;
    child.emit("exit", 1, null);
    child.stderr.write("failed to initialize sqlite state runtime");
    child.emit("close", 1, null);
    try {
      await result;
    } finally {
      child.stdout.end();
      child.stderr.end();
      child.stdin.end();
    }
  });

  test.each([
    {
      stderr: "Error: failed to initialize sqlite state runtime under /isolated/.codex",
      reason: "sqlite_state_initialization",
    },
    { stderr: "database is locked while loading configuration", reason: "other" },
  ] as const)("classifies a failed startup from child stderr as $reason", async (entry) => {
    const child = createCodexAppServerChildProcess();
    const client = new CodexAppServerClient(child, createTestLogger());
    const request = client.request("initialize", {});
    child.stderr.write(entry.stderr);
    child.exitCode = 1;
    child.emit("exit", 1, null);

    await expect(request).rejects.toMatchObject({
      name: "CodexAppServerExitError",
      reason: entry.reason,
      exitCode: 1,
      exitSignal: null,
      stderr: entry.stderr,
    } satisfies Partial<CodexAppServerExitError>);
    child.stdout.end();
    child.stderr.end();
    child.stdin.end();
  });

  test("ignores non-JSON stdout lines without dropping pending requests", async () => {
    const child = createCodexAppServerChildProcess();
    const client = new CodexAppServerClient(child, createTestLogger());

    const request = client.request("model/list", {});
    child.stdout.write("Codex ha iniciado en modo localizado\n");
    child.stdout.write('{"id":1,"result":{"data":[]}}\n');

    await expect(request).resolves.toEqual({ data: [] });
    child.stdout.end();
    child.stderr.end();
    child.stdin.end();
  });

  test("keeps a JSON message intact when it contains raw U+2028/U+2029", async () => {
    const child = createCodexAppServerChildProcess();
    const client = new CodexAppServerClient(child, createTestLogger());

    const request = client.request("thread/resume", {});
    const text = "a\u2028b\u2029c\u0085d";
    // Codex does not escape U+2028/U+2029 in JSON output, so write them raw.
    const message = `{"id":1,"result":{"text":"${text}"}}\n`;
    const bytes = Buffer.from(message, "utf8");
    // Split mid-way (inside a multi-byte character) to exercise chunk boundaries.
    child.stdout.write(bytes.subarray(0, 28));
    child.stdout.write(bytes.subarray(28));

    await expect(request).resolves.toEqual({ text });
    child.stdout.end();
    child.stderr.end();
    child.stdin.end();
  });

  test("reads a multi-megabyte JSON message arriving in 64 KB chunks", async () => {
    const child = createCodexAppServerChildProcess();
    const client = new CodexAppServerClient(child, createTestLogger());

    const request = client.request("thread/resume", {});
    // A resumed long thread arrives as one large line, split into 64 KB stdout chunks.
    const text = "x".repeat(32 * 1024 * 1024);
    const bytes = Buffer.from(`{"id":1,"result":{"text":"${text}"}}\n`, "utf8");
    const chunkSize = 64 * 1024;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      child.stdout.write(bytes.subarray(offset, offset + chunkSize));
    }

    await expect(request).resolves.toEqual({ text });
    child.stdout.end();
    child.stderr.end();
    child.stdin.end();
  });

  test("dispose rejects pending requests instead of leaving them hanging", async () => {
    const child = createCodexAppServerChildProcess();
    const client = new CodexAppServerClient(child, createTestLogger());

    const request = client.request("initialize", {});
    await client.dispose();

    await expect(request).rejects.toThrow("Codex app-server client is closed");
  });

  test("dispose rejects until the child has actually exited", async () => {
    vi.useFakeTimers();
    const child = createCodexAppServerChildProcess();
    child.kill = () => true;
    const client = new CodexAppServerClient(child, createTestLogger());
    try {
      for (let i = 0; i < 2; i++) {
        const closing = expect(client.dispose()).rejects.toThrow(
          "did not report exit after SIGKILL",
        );
        await vi.advanceTimersByTimeAsync(3_000);
        await closing;
      }
      child.exitCode = 0;
      child.emit("exit", 0, null);
      await expect(client.dispose()).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
      child.stdout.end();
      child.stderr.end();
    }
  });

  test.each([
    "item/commandExecution/requestApproval",
    "item/fileChange/requestApproval",
    "item/tool/requestUserInput",
    "tool/requestUserInput",
  ])("answers server-initiated %s requests through registered handlers", async (method) => {
    const codex = createFakeCodexAppServer();
    const client = new CodexAppServerClient(codex.child, createTestLogger());
    const handlerCalls: unknown[] = [];
    client.setRequestHandler(method, async (params) => {
      handlerCalls.push(params);
      return { ok: true };
    });

    const response = codex.nextResponse();
    codex.child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method, params: {} })}\n`);

    await expect(response).resolves.toBe('{"id":7,"result":{"ok":true}}\n');
    expect(handlerCalls).toEqual([{}]);
    codex.child.stdout.end();
    codex.child.stderr.end();
    codex.child.stdin.end();
  });

  test("forks a Codex thread through thread/fork", async () => {
    const codex = createFakeCodexAppServer({
      "thread/fork": (params) => ({
        thread: {
          id: "forked-thread",
          sessionId: "forked-session",
          forkedFromId: (params as { threadId?: string }).threadId,
          turns: [],
        },
        model: "gpt-5.4",
        modelProvider: "openai",
        serviceTier: null,
        cwd: "/workspace/project",
        runtimeWorkspaceRoots: [],
        instructionSources: [],
        approvalPolicy: "on-request",
        approvalsReviewer: null,
        sandbox: { type: "workspaceWrite", networkAccess: false },
        activePermissionProfile: null,
        reasoningEffort: null,
      }),
    });
    const client = new CodexAppServerClient(codex.child, createTestLogger());

    const forked = await client.forkThread({
      threadId: "source-thread",
      cwd: "/workspace/project",
      excludeTurns: true,
    });

    expect(forked.thread.id).toBe("forked-thread");
    expect(forked.thread.forkedFromId).toBe("source-thread");
    codex.assertNoErrors();
    codex.child.stdout.end();
    codex.child.stderr.end();
    codex.child.stdin.end();
  });

  test("rolls back a Codex thread by N turns", async () => {
    const codex = createFakeCodexAppServer({
      "thread/rollback": (params) => {
        expect(params).toEqual({ threadId: "forked-thread", numTurns: 2 });
        return {
          thread: {
            id: "forked-thread",
            sessionId: "forked-session",
            turns: [{ id: "remaining-turn" }],
          },
        };
      },
    });
    const client = new CodexAppServerClient(codex.child, createTestLogger());

    const rolledBack = await client.rollbackThread({
      threadId: "forked-thread",
      numTurns: 2,
    });

    expect(rolledBack.thread.id).toBe("forked-thread");
    expect(rolledBack.thread.turns).toEqual([{ id: "remaining-turn" }]);
    codex.assertNoErrors();
    codex.child.stdout.end();
    codex.child.stderr.end();
    codex.child.stdin.end();
  });
});

describe("Codex stdout byte admission", () => {
  test("an oversized response fails only its own request", async () => {
    const child = createCodexAppServerChildProcess();
    const client = new CodexAppServerClient(child, createTestLogger());
    const terminations: Error[] = [];
    client.setUnexpectedTerminationHandler((error) => terminations.push(error));
    const oversized = client.request("thread/items/list", {}).catch((error: Error) => error);
    const other = client.request("model/list", {});
    const chunk = Buffer.alloc(64 * 1024, "x");
    child.stdout.write('{"id":1,"result":"');
    for (let index = 0; index < 2049; index++) child.stdout.write(chunk);
    child.stdout.write('"}\n{"id":2,"result":{"data":[]}}\n');

    expect(await oversized).toMatchObject({
      name: "CodexAppServerResponseTooLargeError",
      method: "thread/items/list",
      limitBytes: 128 * 1024 * 1024,
    });
    await expect(other).resolves.toEqual({ data: [] });
    const next = client.request("model/list", {});
    child.stdout.write('{"id":3,"result":{"data":["next"]}}\n');
    await expect(next).resolves.toEqual({ data: ["next"] });
    expect(terminations).toEqual([]);
    await client.dispose();
    child.stdout.end();
    child.stderr.end();
  });

  test("an oversized notification fails pending requests and the session", async () => {
    const child = createCodexAppServerChildProcess();
    const client = new CodexAppServerClient(child, createTestLogger());
    const terminations: Error[] = [];
    client.setUnexpectedTerminationHandler((error) => terminations.push(error));
    const request = client.request("thread/resume", {}, 1000).catch((error: Error) => error);
    const chunk = Buffer.alloc(64 * 1024, "x");
    child.stdout.write('{"method":"item/completed","params":"');
    for (let index = 0; index < 2048; index++) child.stdout.write(chunk);
    const error = await request;
    expect(error).toMatchObject({
      name: "ProviderStreamLimitError",
      code: "PROVIDER_STREAM_LINE_TOO_LARGE",
      limitBytes: 128 * 1024 * 1024,
    });
    expect(terminations).toEqual([error]);
    expect(client.hasPendingRequests()).toBe(false);
    child.stdout.write('"}\n{"id":1,"result":"late"}\n');
    await expect(client.request("model/list")).rejects.toThrow("closed");
    await client.dispose();
    child.stdout.end();
    child.stderr.end();
  });
});

test.skipIf(process.platform === "win32")(
  "dispose confirms a tool exits even if the app-server exits first",
  () =>
    withDetachedTool(async (owner, toolPid) => {
      const client = new CodexAppServerClient(owner, createTestLogger());
      await client.dispose();
      expect(owner.signalCode).toBe("SIGTERM");
      expect(isExecutingProcess(toolPid)).toBe(false);
    }),
);

test.skipIf(process.platform === "win32")(
  "dispose retains tools found by a snapshot when the app-server exits during capture",
  () =>
    withDetachedTool(async (owner, toolPid) => {
      let captured = false;
      const descendants = new CapturedProcessDescendants({
        readProcessTable: async (timeoutMs) => {
          const snapshot = await readPosixProcessTable(timeoutMs);
          if (!captured) {
            captured = true;
            expect(snapshot).toContainEqual(
              expect.objectContaining({ pid: toolPid, parentPid: owner.pid }),
            );
            const exited = once(owner, "exit");
            owner.kill("SIGTERM");
            await exited;
            expect(isExecutingProcess(toolPid)).toBe(true);
          }
          return snapshot;
        },
      });
      const client = new CodexAppServerClient(owner, createTestLogger(), undefined, descendants);

      await client.dispose();
      expect(isExecutingProcess(toolPid)).toBe(false);
    }),
);

test.skipIf(process.platform === "win32")(
  "dispose can retry a surviving tool after the app-server exits",
  () =>
    withDetachedTool(async (owner, toolPid) => {
      let failSignal = true;
      const descendants = new CapturedProcessDescendants({
        signalProcess: (pid, signal) => {
          if (failSignal && pid === toolPid) {
            throw Object.assign(new Error("Cannot signal tool"), { code: "EPERM" });
          }
          process.kill(pid, signal);
        },
      });
      const client = new CodexAppServerClient(owner, createTestLogger(), undefined, descendants);

      await expect(client.dispose()).rejects.toThrow("Cannot signal tool");
      expect(owner.signalCode).toBe("SIGTERM");
      expect(isExecutingProcess(toolPid)).toBe(true);

      failSignal = false;
      await client.dispose();
      expect(isExecutingProcess(toolPid)).toBe(false);
    }),
);

test.skipIf(process.platform === "win32")(
  "dispose confirms a tool's child exits after being reparented during graceful shutdown",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-fork-on-term-"));
    const pidPath = join(dir, "late-child");
    const readLatePid = async () => Number(await readFile(pidPath, "utf8").catch(() => ""));
    try {
      await withDetachedTool(
        async (owner, toolPid) => {
          const client = new CodexAppServerClient(owner, createTestLogger());
          await client.dispose();

          const latePid = await readLatePid();
          expect(latePid).toBeGreaterThan(0);
          expect(isExecutingProcess(toolPid)).toBe(false);
          expect(isExecutingProcess(latePid)).toBe(false);
        },
        {
          toolSource: `
          const { spawn } = require("node:child_process");
          const { writeFileSync } = require("node:fs");
          process.on("SIGTERM", () => {
            const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
            writeFileSync(${JSON.stringify(pidPath)}, String(child.pid));
            process.exit();
          });
          process.send(process.pid);
          setInterval(() => {}, 1000);
        `,
          exitAfterTool: true,
        },
      );
    } finally {
      const latePid = await readLatePid();
      if (latePid && isExecutingProcess(latePid)) process.kill(latePid, "SIGKILL");
      await rm(dir, { recursive: true, force: true });
    }
  },
);

async function withDetachedTool(
  run: (owner: ChildProcessWithoutNullStreams, toolPid: number) => Promise<void>,
  options: { toolSource?: string; exitAfterTool?: boolean } = {},
): Promise<void> {
  const toolSource =
    options.toolSource ??
    `
    process.on("SIGTERM", () => {});
    process.send(process.pid);
    setInterval(() => {}, 1000);
  `;
  const owner = spawn(process.execPath, [
    "-e",
    `
    const { spawn } = require("node:child_process");
    const tool = spawn(process.execPath, ["-e", ${JSON.stringify(toolSource)}],
      { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    tool.on("message", (pid) => console.log(pid));
    if (${options.exitAfterTool === true})
      process.on("SIGTERM", () => {
        if (tool.exitCode !== null || tool.signalCode !== null) process.exit();
        tool.once("exit", () => process.exit());
      });
  `,
  ]);
  const lines = createInterface({ input: owner.stdout });
  let toolPid: number | undefined;
  try {
    const [pid] = await once(lines, "line", { signal: AbortSignal.timeout(3_000) });
    toolPid = Number(pid);
    expect(toolPid).toBeGreaterThan(0);
    await run(owner, toolPid);
  } finally {
    lines.close();
    if (toolPid && isExecutingProcess(toolPid)) process.kill(toolPid, "SIGKILL");
    owner.kill("SIGKILL");
  }
}

// An exited tool can still have a process table entry until its parent reaps it.
function isExecutingProcess(pid: number): boolean {
  try {
    return !execFileSync("ps", ["-p", String(pid), "-o", "stat="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .trim()
      .startsWith("Z");
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}
