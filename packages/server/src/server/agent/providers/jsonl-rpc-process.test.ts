import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { PassThrough } from "node:stream";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createProcessLauncher } from "../../../process-launcher/index.js";
import { JsonlRpcProcess, type JsonlRpcExit } from "./jsonl-rpc-process.js";

const CHILD_SOURCE = String.raw`
const readline = require("node:readline");

function respond(command, success, data, error) {
  process.stdout.write(JSON.stringify({
    type: "response",
    id: command.id,
    command: command.type,
    success,
    data,
    error,
  }) + "\n");
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  const command = JSON.parse(line);
  if (command.type === "echo") {
    setTimeout(() => respond(command, true, {
      value: command.value,
      cwd: process.cwd(),
      env: process.env.JSONL_RPC_TEST_VALUE,
      args: process.argv.slice(1),
    }), command.delayMs || 0);
    return;
  }
  if (command.type === "emit") {
    process.stdout.write("not json\n");
    process.stdout.write('{"type":"notice","text":"a');
    setTimeout(() => {
      process.stdout.write('\\u2028b"}\r\n');
      respond(command, true, null);
    }, 5);
    return;
  }
  if (command.type === "fail") {
    respond(command, false, null, "child rejected the request");
    return;
  }
  if (command.type === "hang") {
    return;
  }
  if (command.type === "exit") {
    process.stderr.write("child exploded");
    setTimeout(() => process.exit(7), 5);
  }
});
`;

const TOOL_CHILD_SOURCE = String.raw`
const { spawn } = require("node:child_process");
const tool = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); process.stdout.write("ready"); setInterval(() => {}, 1_000);'], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
const ready = new Promise((resolve) => tool.stdout.once("data", resolve));
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const request = JSON.parse(line);
  if (request.type !== "tool_pid") return;
  await ready;
  process.stdout.write(JSON.stringify({
    type: "response", command: request.type, id: request.id, success: true, data: tool.pid,
  }) + "\n");
});
`;

async function isRunningOnLinux(pid: number): Promise<boolean> {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined);
  return stat !== undefined && stat[stat.lastIndexOf(")") + 2] !== "Z";
}

const CLOSED_STDIN_CHILD_SOURCE = String.raw`
const fs = require("node:fs");

fs.closeSync(0);
process.stdout.write(JSON.stringify({ type: "stdin_closed" }) + "\n");
setInterval(() => {}, 1_000);
`;

interface InMemoryChildProcess extends ChildProcessWithoutNullStreams {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
}

interface StartProcessOptions {
  child?: ChildProcessWithoutNullStreams;
  defaultRequestTimeoutMs?: number;
  gracefulSignalScope?: "tree" | "process";
  source?: string;
}

function createInMemoryChildProcess(): InMemoryChildProcess {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
  }) as InMemoryChildProcess;
  child.kill = ((signal?: NodeJS.Signals | number) => {
    queueMicrotask(() => child.emit("exit", null, signal ?? null));
    return true;
  }) as ChildProcessWithoutNullStreams["kill"];
  return child;
}

function startProcess(options: StartProcessOptions = {}): JsonlRpcProcess {
  const child = options.child;
  return new JsonlRpcProcess({
    launch: {
      command: process.execPath,
      args: ["-e", options.source ?? CHILD_SOURCE, "--", "resolved-arg"],
      cwd: process.cwd(),
      env: { JSONL_RPC_TEST_VALUE: "resolved-env" },
    },
    logger: pino({ level: "silent" }),
    defaultRequestTimeoutMs: options.defaultRequestTimeoutMs,
    ...(options.gracefulSignalScope ? { gracefulSignalScope: options.gracefulSignalScope } : {}),
    ...(child ? { spawn: () => child } : {}),
  });
}

function nextExit(transport: JsonlRpcProcess): Promise<JsonlRpcExit> {
  return new Promise((resolve) => {
    const unsubscribe = transport.onExit((exit) => {
      unsubscribe();
      resolve(exit);
    });
  });
}

describe("JsonlRpcProcess", () => {
  test("spawns a resolved command and correlates concurrent requests", async () => {
    const transport = startProcess();

    try {
      const slow = transport.request({ type: "echo", value: "first", delayMs: 20 });
      const fast = transport.request({ type: "echo", value: "second" });

      await expect(Promise.all([slow, fast])).resolves.toEqual([
        {
          value: "first",
          cwd: process.cwd(),
          env: "resolved-env",
          args: ["resolved-arg"],
        },
        {
          value: "second",
          cwd: process.cwd(),
          env: "resolved-env",
          args: ["resolved-arg"],
        },
      ]);
    } finally {
      await transport.close();
    }
  });

  test("publishes complete LF-delimited JSON messages", async () => {
    const transport = startProcess();
    const messages: Record<string, unknown>[] = [];
    transport.onMessage((message) => messages.push(message));

    try {
      await transport.request({ type: "emit" });

      expect(messages).toEqual([{ type: "notice", text: "a\u2028b" }]);
    } finally {
      await transport.close();
    }
  });

  test("publishes unmatched responses without publishing the response that settles a request", async () => {
    const child = createInMemoryChildProcess();
    const transport = startProcess({ child });
    const messages: Record<string, unknown>[] = [];
    transport.onMessage((message) => messages.push(message));

    try {
      const { id, promise } = transport.startRequest({ type: "prompt" });
      const response = { id, type: "response", command: "prompt" };
      const rejection = { ...response, success: false, error: "rejected after acknowledgement" };
      const unknownResponse = { ...response, id: "unknown-request", success: true };
      child.stdout.write(`${JSON.stringify({ ...response, success: true })}\n`);
      child.stdout.write(`${JSON.stringify(rejection)}\n`);
      child.stdout.write(`${JSON.stringify(unknownResponse)}\n`);

      await expect(promise).resolves.toBeUndefined();
      expect(messages).toEqual([rejection, unknownResponse]);
    } finally {
      await transport.close();
    }
  });

  test("rejects unsuccessful responses", async () => {
    const transport = startProcess();

    try {
      await expect(transport.request({ type: "fail" })).rejects.toThrow(
        "child rejected the request",
      );
    } finally {
      await transport.close();
    }
  });

  test("includes buffered stderr when a request times out", async () => {
    const child = createInMemoryChildProcess();
    const transport = startProcess({ child, defaultRequestTimeoutMs: 50 });

    try {
      child.stderr.write("still waiting");

      await expect(transport.request({ type: "hang" })).rejects.toThrow(
        /JSONL RPC request timed out phase=hang elapsedMs=\d+ timeoutMs=50\nstill waiting/,
      );
    } finally {
      await transport.close();
    }
  });

  test("null timeout waits past short wall-clock limits until the response arrives", async () => {
    const transport = startProcess();

    try {
      await expect(
        transport.request({ type: "echo", value: "slow", delayMs: 80 }, null),
      ).resolves.toMatchObject({ value: "slow" });
    } finally {
      await transport.close();
    }
  });

  test("null timeout still rejects when the process is closed", async () => {
    const transport = startProcess();
    await transport.request({ type: "echo", value: "ready" });
    const request = transport.request({ type: "hang" }, null);

    const rejection = expect(request).rejects.toThrow("JSONL RPC process is closed");
    await transport.close();

    await rejection;
  });

  test("rejects pending requests and publishes stderr when the child exits", async () => {
    const transport = startProcess();
    const exit = nextExit(transport);

    const request = transport.request({ type: "exit" });

    await expect(request).rejects.toThrow("child exploded");
    await expect(exit).resolves.toMatchObject({
      code: 7,
      signal: null,
      error: expect.objectContaining({
        message: expect.stringContaining("child exploded"),
      }),
    });
  });

  test("rejects pending requests while shutting down the child process", async () => {
    const transport = startProcess();
    await transport.request({ type: "echo", value: "ready" });
    const request = transport.request({ type: "hang" });

    const rejection = expect(request).rejects.toThrow("JSONL RPC process is closed");
    await transport.close();

    await rejection;
  });

  test("closes the transport when a direct send synchronously throws EPIPE", async () => {
    const child = createInMemoryChildProcess();
    const transport = startProcess({ child });

    child.stdin.write = () => {
      throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    };

    expect(() => transport.send({ type: "notice" })).not.toThrow();
    await expect(transport.request({ type: "echo", value: "after" })).rejects.toThrow(
      "JSONL RPC process is closed",
    );
  });

  // Closing fd 0 does not sever the inherited pipe on Windows, so this fixture cannot produce EPIPE.
  test.skipIf(process.platform === "win32")(
    "keeps the parent alive when a real child closes its stdin pipe",
    async () => {
      const transport = startProcess({ source: CLOSED_STDIN_CHILD_SOURCE });
      const stdinClosed = new Promise<void>((resolve) => {
        const unsubscribe = transport.onMessage((message) => {
          if (message.type !== "stdin_closed") return;
          unsubscribe();
          resolve();
        });
      });

      await stdinClosed;
      await expect(transport.request({ type: "echo", value: "after" })).rejects.toThrow(
        /EPIPE|stdin is not writable/,
      );
      await expect(transport.request({ type: "echo", value: "later" })).rejects.toThrow(
        "JSONL RPC process is closed",
      );
    },
  );

  test("requestStopWork retires a live child that does not answer Stop", async () => {
    const transport = startProcess();
    try {
      await transport.request({ type: "echo" });
      const exit = nextExit(transport);

      await expect(
        transport.requestStopWork({ type: "hang" }, { timeoutMs: 100, canRetire: () => true }),
      ).resolves.toBeUndefined();
      await expect(exit).resolves.toMatchObject({ stopTimedOut: true });
    } finally {
      await transport.close();
    }
  });

  test.skipIf(process.platform !== "linux").each(["tree", "process"] as const)(
    "Stop timeout ends a detached tool that ignores SIGTERM (%s)",
    async (gracefulSignalScope) => {
      const transport = startProcess({
        source: TOOL_CHILD_SOURCE,
        gracefulSignalScope,
      });
      let toolPid: number | undefined;
      try {
        toolPid = Number(await transport.request({ type: "tool_pid" }, 5_000));
        await transport.requestStopWork(
          { type: "hang" },
          { timeoutMs: 100, canRetire: () => true },
        );
        const pid = toolPid;
        await vi.waitFor(async () => expect(await isRunningOnLinux(pid)).toBe(false));
      } finally {
        if (toolPid && (await isRunningOnLinux(toolPid))) process.kill(toolPid, "SIGKILL");
        await transport.close();
      }
    },
  );

  test("requestStopWork leaves the child alive once the interrupted turn is gone", async () => {
    const transport = startProcess();
    try {
      await transport.request({ type: "echo" });

      await expect(
        transport.requestStopWork({ type: "hang" }, { timeoutMs: 100, canRetire: () => false }),
      ).rejects.toThrow("request timed out");
      await expect(transport.request({ type: "echo", value: "next turn" })).resolves.toMatchObject({
        value: "next turn",
      });
    } finally {
      await transport.close();
    }
  });

  test("requestStopWork resolves once the child has exited", async () => {
    const child = createInMemoryChildProcess();
    const transport = startProcess({ child });

    child.emit("exit", 1, null);

    await expect(transport.requestStopWork({ type: "abort" })).resolves.toBeUndefined();
  });

  // A dying child's stdin pipe breaks a fraction before its exit event, so deciding at the
  // moment of the write failure would refuse a stop the runtime did honor.
  test("requestStopWork resolves when stdin fails just before the child exits", async () => {
    const child = createInMemoryChildProcess();
    const transport = startProcess({ child });

    const stopped = transport.requestStopWork({ type: "abort" });
    child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));

    await expect(stopped).resolves.toBeUndefined();
  });

  // `close()` and a spawn error dispose the transport before the child is known to be
  // gone, and a child can outlive SIGKILL, so a disposed transport is not proof that the
  // requested work stopped.
  test("requestStopWork keeps failing while the transport is disposed but the child has not exited", async () => {
    const child = createInMemoryChildProcess();
    const transport = startProcess({ child });

    child.emit("error", new Error("spawn failed"));

    await expect(transport.requestStopWork({ type: "abort" })).rejects.toThrow(
      "JSONL RPC process is closed",
    );
  });

  test("stdin error events close the transport instead of becoming uncaught exceptions", async () => {
    const child = createInMemoryChildProcess();
    const transport = startProcess({ child });
    const request = transport.request({ type: "hang" });
    const err = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });

    child.stdin.emit("error", err);

    await expect(request).rejects.toThrow("write EPIPE");
    await expect(transport.request({ type: "echo", value: "after" })).rejects.toThrow(
      "JSONL RPC process is closed",
    );
  });

  test("a non-writable stdin closes the transport instead of hanging the request", async () => {
    const child = createInMemoryChildProcess();
    const transport = startProcess({ child });
    child.stdin.end();

    await expect(transport.request({ type: "hang" })).rejects.toThrow(
      "JSONL RPC stdin is not writable",
    );
    await expect(transport.request({ type: "echo", value: "after" })).rejects.toThrow(
      "JSONL RPC process is closed",
    );
  });

  test("reassembles protocol v2 chunked responses into the logical frame", async () => {
    const child = createInMemoryChildProcess();
    const transport = startProcess({ child });

    try {
      let buffer = "";
      const sentRequest = new Promise<Record<string, unknown>>((resolve) => {
        child.stdin.on("data", (chunk) => {
          buffer += chunk.toString();
          const newlineIndex = buffer.indexOf("\n");
          if (newlineIndex === -1) return;
          resolve(JSON.parse(buffer.slice(0, newlineIndex)) as Record<string, unknown>);
        });
      });

      const request = transport.request({ type: "chunked" });
      const command = await sentRequest;

      // Emit a logical response split into protocol v2 chunk frames.
      const value = "x".repeat(1024 * 1024);
      const logical = JSON.stringify({
        id: command.id,
        type: "response",
        command: command.type,
        success: true,
        data: { value },
      });
      const bytes = Buffer.from(logical, "utf8");
      expect(bytes.byteLength).toBeGreaterThan(1024 * 1024);
      const chunkPayload = 256 * 1024;
      const count = Math.ceil(bytes.length / chunkPayload);
      expect(count).toBeGreaterThan(1);
      for (let index = 0; index < count; index++) {
        child.stdout.write(
          `${JSON.stringify({
            type: "rpc_chunk",
            chunkId: "seq1",
            index,
            count,
            byteLength: bytes.length,
            data: bytes
              .subarray(index * chunkPayload, (index + 1) * chunkPayload)
              .toString("base64"),
          })}\n`,
        );
      }

      await expect(request).resolves.toEqual({ value });
    } finally {
      await transport.close();
    }
  });

  test("rejects protocol v2 chunks larger than the transport payload limit", async () => {
    const child = createInMemoryChildProcess();
    const transport = startProcess({ child });

    try {
      let buffer = "";
      const sentRequest = new Promise<Record<string, unknown>>((resolve) => {
        child.stdin.on("data", (chunk) => {
          buffer += chunk.toString();
          const newlineIndex = buffer.indexOf("\n");
          if (newlineIndex === -1) return;
          resolve(JSON.parse(buffer.slice(0, newlineIndex)) as Record<string, unknown>);
        });
      });

      const request = transport.request({ type: "oversized-chunks" });
      const command = await sentRequest;
      const logicalResponse = (value: string): Buffer =>
        Buffer.from(
          JSON.stringify({
            id: command.id,
            type: "response",
            command: command.type,
            success: true,
            data: { value },
          }),
          "utf8",
        );
      const oversized = logicalResponse(`invalid-${"x".repeat(1024 * 1024)}`);
      const split = Math.ceil(oversized.byteLength / 2);
      expect(split).toBeGreaterThan(256 * 1024);
      for (let index = 0; index < 2; index += 1) {
        child.stdout.write(
          `${JSON.stringify({
            type: "rpc_chunk",
            chunkId: "oversized",
            index,
            count: 2,
            byteLength: oversized.byteLength,
            data: oversized.subarray(index * split, (index + 1) * split).toString("base64"),
          })}\n`,
        );
      }

      const valid = logicalResponse(`valid-${"x".repeat(1024 * 1024)}`);
      const count = Math.ceil(valid.byteLength / (256 * 1024));
      for (let index = 0; index < count; index += 1) {
        child.stdout.write(
          `${JSON.stringify({
            type: "rpc_chunk",
            chunkId: "valid",
            index,
            count,
            byteLength: valid.byteLength,
            data: valid.subarray(index * 256 * 1024, (index + 1) * 256 * 1024).toString("base64"),
          })}\n`,
        );
      }

      const response = (await request) as { value: string };
      expect(response.value.startsWith("valid-")).toBe(true);
    } finally {
      await transport.close();
    }
  });
});

describe("stdin failure before exit", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("blocks writes immediately and reports exit stderr before rejecting pending requests", async () => {
    const child = createInMemoryChildProcess();
    const transport = startProcess({ child });
    const events: string[] = [];
    const exit = nextExit(transport);
    transport.onExit(() => events.push("exit"));
    const { id, promise } = transport.startRequest({ type: "get_state" }, 1);
    const pending = transport.request({ type: "hang" }, null);
    function recordRejection(error: Error) {
      events.push("rejected");
      return error;
    }
    const outcomes = [promise.catch(recordRejection), pending.catch(recordRejection)];
    const failure = new Error("broken pipe");
    const written = child.stdin.readableLength;
    child.stdin.emit("error", failure);
    expect(transport.closed.aborted).toBe(false);
    transport.send({ type: "notice" });
    await expect(transport.request({ type: "echo" })).rejects.toThrow("process is closed");
    expect(child.stdin.readableLength).toBe(written);

    child.stdout.write(`${JSON.stringify({ type: "response", id, success: true })}\n`);
    await vi.advanceTimersByTimeAsync(10);
    expect(events).toEqual([]);
    child.stderr.write("Error: Unknown option: --invalid-option\n");
    child.emit("exit", 1, null);
    child.stderr.end();
    const { error } = await exit;
    expect(error.message).toContain("Error: Unknown option: --invalid-option");
    for (const outcome of outcomes) expect(await outcome).toBe(error);
    expect(events).toEqual(["exit", "rejected", "rejected"]);
    expect(transport.closed.aborted).toBe(true);
    expect(transport.closed.reason).toBe(error);
  });

  test("drains late stderr arriving after exit before finalizing requests and closed", async () => {
    const child = createInMemoryChildProcess();
    const transport = startProcess({ child });
    const exit = nextExit(transport);
    const rejected = vi.fn((error: Error) => error);
    const outcome = transport.request({ type: "get_state" }, 10).catch(rejected);

    child.emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(20);
    expect(rejected).not.toHaveBeenCalled();
    expect(transport.closed.aborted).toBe(false);

    child.stderr.write("Error: Unknown option: --invalid-option\n");
    child.stderr.end();
    const { error } = await exit;
    expect(error.message).toContain("Error: Unknown option: --invalid-option");
    expect(await outcome).toBe(error);
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(transport.closed.reason).toBe(error);
  });

  test("bounds stderr drain after exit when stderr stays open", async () => {
    const child = createInMemoryChildProcess();
    const transport = startProcess({ child });
    const exit = nextExit(transport);
    const rejected = vi.fn((error: Error) => error);
    const outcome = transport.request({ type: "get_state" }, null).catch(rejected);

    child.stderr.write("partial diagnostic\n");
    child.emit("exit", 1, null);

    await vi.advanceTimersByTimeAsync(50);
    expect(rejected).not.toHaveBeenCalled();
    expect(transport.closed.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(50);
    const { error } = await exit;
    expect(error.message).toContain("exited with code 1 and signal null");
    expect(error.message).toContain("partial diagnostic");
    expect(await outcome).toBe(error);
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(transport.closed.reason).toBe(error);
  });

  test("reports the exit status on a silent exit during the stdin grace window", async () => {
    const child = createInMemoryChildProcess();
    const transport = startProcess({ child });
    const exit = nextExit(transport);
    const failure = new Error("broken pipe");
    const request = transport.request({ type: "hang" }, null);
    child.stdin.emit("error", failure);
    child.emit("exit", 1, null);
    child.stderr.end();
    const { error } = await exit;
    expect(error.message).toContain("exited with code 1 and signal null");
    await expect(request).rejects.toBe(error);
    expect(transport.closed.reason).toBe(error);
  });

  test("keeps pending requests alive for Stop retirement when stdin fails during SIGKILL", async () => {
    const child = createInMemoryChildProcess();
    child.kill = vi.fn(() => true);
    const transport = startProcess({ child });
    const exit = nextExit(transport);
    const promptRejected = vi.fn();
    void transport.request({ type: "prompt" }, null).catch(promptRejected);
    const stopped = transport.requestStopWork(
      { type: "abort" },
      { timeoutMs: 100, canRetire: () => true },
    );

    await vi.advanceTimersByTimeAsync(100);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));

    await vi.advanceTimersByTimeAsync(200);
    expect(promptRejected).not.toHaveBeenCalled();
    expect(transport.closed.aborted).toBe(false);

    child.emit("exit", null, "SIGKILL");
    child.stderr.end();
    const { error, stopTimedOut } = await exit;
    await expect(stopped).resolves.toBeUndefined();
    expect(stopTimedOut).toBe(true);
    expect(error.message).toContain("signal SIGKILL");
    expect(promptRejected).toHaveBeenCalledExactlyOnceWith(error);
    expect(transport.closed.reason).toBe(error);
  });

  test("bounds the wait even without a request timeout and refuses Stop without exit", async () => {
    const child = createInMemoryChildProcess();
    const kill = vi.fn(() => true);
    child.kill = kill;
    const transport = startProcess({ child, gracefulSignalScope: "process" });
    const failure = new Error("broken pipe");
    const rejected = vi.fn();
    void transport.request({ type: "hang" }, null).catch(rejected);
    child.stdin.emit("error", failure);
    const stopped = vi.fn();
    void transport.requestStopWork({ type: "abort" }).then(stopped, stopped);

    await vi.advanceTimersByTimeAsync(10);
    expect(rejected).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(transport.closed.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(90);
    expect(rejected).toHaveBeenCalledExactlyOnceWith(failure);
    expect(transport.closed.reason).toBe(failure);
    expect(kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(stopped).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(kill).toHaveBeenLastCalledWith("SIGKILL");
    expect(stopped).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
  });

  test("explicit close rejects immediately and waits with Stop for cleanup", async () => {
    const child = createInMemoryChildProcess();
    child.kill = () => true;
    const transport = startProcess({ child });
    const rejected = vi.fn();
    void transport.request({ type: "hang" }).catch(rejected);
    child.stdin.emit("error", new Error("broken pipe"));
    const reason = new Error("canceled");
    const cleanedUp = vi.fn();
    const stopped = transport.requestStopWork({ type: "abort" }).then(cleanedUp);
    const closed = transport.close(reason).then(cleanedUp);
    await vi.advanceTimersByTimeAsync(0);
    expect(rejected).toHaveBeenCalledExactlyOnceWith(reason);
    expect(transport.closed.reason).toBe(reason);
    expect(cleanedUp).not.toHaveBeenCalled();
    child.emit("exit", null, "SIGTERM");
    await Promise.all([stopped, closed]);
    expect(cleanedUp).toHaveBeenCalledTimes(2);
  });

  test("a stream failure takes precedence over stdin and exit stderr", async () => {
    const child = createInMemoryChildProcess();
    const transport = startProcess({ child });
    const exit = nextExit(transport);
    const rejected = vi.fn();
    void transport.request({ type: "hang" }).catch(rejected);
    child.stdin.emit("error", new Error("broken pipe"));
    child.stderr.write("other diagnostics");
    child.stdout.write(Buffer.alloc(64 * 1024 * 1024 + 1, "x"));
    await vi.advanceTimersByTimeAsync(0);
    const { error } = await exit;
    expect(error.name).toBe("ProviderStreamLimitError");
    expect(rejected).toHaveBeenCalledExactlyOnceWith(error);
    expect(transport.closed.reason).toBe(error);
  });

  test("a child error rejects immediately during the wait without hanging close", async () => {
    const child = createInMemoryChildProcess();
    child.kill = vi.fn(() => false);
    const transport = startProcess({ child });
    const rejected = vi.fn();
    void transport.request({ type: "hang" }).catch(rejected);
    child.stdin.emit("error", new Error("broken pipe"));
    const failure = new Error("spawn failed");
    child.emit("error", failure);
    const closed = vi.fn();
    void transport.close().then(closed);
    await vi.advanceTimersByTimeAsync(0);
    expect(rejected).toHaveBeenCalledExactlyOnceWith(failure);
    expect(transport.closed.reason).toBe(failure);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(child.kill).not.toHaveBeenCalled();
  });

  test("a bare stdin close without error starts the grace window and rejects a no-timeout request", async () => {
    const child = createInMemoryChildProcess();
    const kill = vi.fn(() => true);
    child.kill = kill;
    const transport = startProcess({ child, gracefulSignalScope: "process" });
    const rejected = vi.fn();
    void transport.request({ type: "prompt" }, null).catch(rejected);

    child.stdin.destroy();
    await vi.advanceTimersByTimeAsync(10);
    expect(rejected).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(90);
    expect(rejected).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "JSONL RPC stdin closed" }),
    );
    expect(transport.closed.reason).toMatchObject({ message: "JSONL RPC stdin closed" });
    expect(kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  });
});

describe.runIf(process.platform === "linux")("Linux ProcessLauncher proxy startup errors", () => {
  async function withLinuxProxyTransport(
    args: string[],
    run: (transport: JsonlRpcProcess) => Promise<void>,
  ): Promise<void> {
    const launcher = createProcessLauncher({ mode: "proxy" });
    await launcher.start();
    try {
      const transport = new JsonlRpcProcess({
        launch: {
          command: process.execPath,
          args,
          cwd: process.cwd(),
        },
        logger: pino({ level: "silent" }),
        diagnosticName: "Pi RPC",
        spawn: (launch) =>
          launcher.spawn(launch.command, launch.args, {
            cwd: launch.cwd,
            stdio: ["pipe", "pipe", "pipe"],
          }) as ChildProcessWithoutNullStreams,
      });
      try {
        await run(transport);
      } finally {
        await transport.close();
      }
    } finally {
      await launcher.close();
    }
  }

  test("surfaces child startup stderr instead of read ECONNRESET", async () => {
    await withLinuxProxyTransport(
      [
        "-e",
        'process.stderr.write("Error: Unknown option: --invalid-option\\n"); process.exit(1);',
      ],
      async (transport) => {
        await expect(transport.request({ type: "get_state" })).rejects.toThrow(
          /Pi RPC process exited with code 1 and signal null\nError: Unknown option: --invalid-option/,
        );
        expect(transport.closed.reason).toBeInstanceOf(Error);
        expect((transport.closed.reason as Error).message).toContain(
          "Error: Unknown option: --invalid-option",
        );
      },
    );
  });

  test("fails a no-timeout request when a proxied child closes stdin with unread input and stays alive", async () => {
    await withLinuxProxyTransport(
      [
        "-e",
        'const fs = require("node:fs"); const buf = Buffer.alloc(1); fs.readSync(0, buf, 0, 1, null); fs.closeSync(0); setInterval(() => {}, 1_000);',
      ],
      async (transport) => {
        await expect(transport.request({ type: "prompt" }, null)).rejects.toThrow(/ECONNRESET/);
        expect(transport.closed.aborted).toBe(true);
      },
    );
  });
});

describe("JSONL stdout byte admission", () => {
  test("fails pending requests and publishes the typed failure to live-turn consumers", async () => {
    const child = createInMemoryChildProcess();
    const process = startProcess({ child });
    const exit = new Promise<JsonlRpcExit>((resolve) => process.onExit(resolve));
    const request = process.request({ type: "hang" }, 1000).catch((error: Error) => error);
    const chunk = Buffer.alloc(64 * 1024, "x");
    child.stdout.write('{"type":"notice","text":"');
    for (let index = 0; index < 1024; index++) child.stdout.write(chunk);
    const error = await request;
    expect(error).toMatchObject({
      name: "ProviderStreamLimitError",
      code: "PROVIDER_STREAM_LINE_TOO_LARGE",
      limitBytes: 64 * 1024 * 1024,
    });
    expect((await exit).error).toBe(error);
    await process.close();
    child.stdout.end();
    child.stderr.end();
  });
});
