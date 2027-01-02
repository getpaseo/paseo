import { createInMemoryPtyBackend } from "./testing/in-memory-pty.js";
import {
  assertExactManyLinesOutput,
  assertExactUtf8Output,
  describePtyContract,
} from "./testing/pty-contract.js";

function createMissingProgramError(command: string): NodeJS.ErrnoException {
  const error = new Error(`spawn ${command} ENOENT`) as NodeJS.ErrnoException;
  error.code = "ENOENT";
  error.syscall = "spawn";
  error.path = command;
  return error;
}

describePtyContract("in-memory PTY backend contract", () => {
  let lastPidByTag = new Map<string, number>();

  const backend = createInMemoryPtyBackend({
    onSpawn(handle) {
      const { command, args } = handle.request;
      if (command === "missing") {
        throw createMissingProgramError(command);
      }

      const [mode, ...rest] = args;
      switch (mode) {
        case "forever": {
          const tag = rest[0];
          if (handle.pid !== null) {
            lastPidByTag.set(tag, handle.pid);
          }
          queueMicrotask(() => {
            handle.emitOutput("READY\n");
          });
          break;
        }
        case "stubborn": {
          const tag = rest[0];
          if (handle.pid !== null) {
            lastPidByTag.set(tag, handle.pid);
          }
          // Ignores hangUp; only force terminates it.
          handle.onHangUp(() => {});
          queueMicrotask(() => {
            handle.emitOutput("READY\n");
          });
          break;
        }
        case "manyLines": {
          const count = Number(rest[0]);
          queueMicrotask(() => {
            const lines: string[] = [];
            for (let i = 0; i < count; i += 1) {
              lines.push(`line-${i}\n`);
            }
            lines.push("LAST\n");
            handle.emitOutput(lines.join(""));
            handle.emitExit({ exitCode: 0, signal: null });
          });
          break;
        }
        case "exitWith": {
          const code = Number(rest[0]);
          queueMicrotask(() => {
            handle.emitExit({ exitCode: code, signal: null });
          });
          break;
        }
        case "reportSize": {
          handle.onResize((cols, rows) => {
            handle.emitOutput(`SIZE=${cols}x${rows}\n`);
          });
          queueMicrotask(() => {
            handle.emitOutput(`SIZE=${handle.cols}x${handle.rows}\n`);
          });
          break;
        }
        case "utf8Burst": {
          const [chunk, repeatRaw] = rest;
          const repeat = Number(repeatRaw);
          queueMicrotask(() => {
            handle.emitOutput(chunk.repeat(repeat) + "END");
            handle.emitExit({ exitCode: 0, signal: null });
          });
          break;
        }
        case "countStdin": {
          const target = Number(rest[0]);
          let received = 0;
          handle.onWrite((data) => {
            received += Buffer.byteLength(data, "utf8");
            if (received >= target) {
              handle.emitOutput(`GOT=${received}\n`);
            }
          });
          queueMicrotask(() => {
            handle.emitOutput("READY\n");
          });
          break;
        }
        case "echoArgv": {
          queueMicrotask(() => {
            handle.emitOutput(`${JSON.stringify(rest)}\n`);
            handle.emitExit({ exitCode: 0, signal: null });
          });
          break;
        }
      }
    },
  });

  let tagCounter = 0;
  function createTrackedProgram(mode: "forever" | "stubborn") {
    const tag = `${mode}-${++tagCounter}`;
    return {
      command: "in-memory",
      args: [mode, tag],
      async isAlive() {
        const pid = lastPidByTag.get(tag);
        return pid !== undefined && backend.isPidAlive(pid);
      },
    };
  }

  return {
    backend,
    cwd: "/in-memory",
    env: {},
    largeInputBytes: 1_000_000,
    assertManyLinesOutput: assertExactManyLinesOutput,
    assertUtf8Output: assertExactUtf8Output,
    programs: {
      forever: () => createTrackedProgram("forever"),
      stubborn: () => createTrackedProgram("stubborn"),
      manyLines: (count) => ({ command: "in-memory", args: ["manyLines", String(count)] }),
      exitWith: (code) => ({ command: "in-memory", args: ["exitWith", String(code)] }),
      reportSize: () => ({ command: "in-memory", args: ["reportSize"] }),
      utf8Burst: ({ chunk, repeat }) => ({
        command: "in-memory",
        args: ["utf8Burst", chunk, String(repeat)],
      }),
      countStdin: (targetBytes) => ({
        command: "in-memory",
        args: ["countStdin", String(targetBytes)],
      }),
      echoArgv: (argv) => ({ command: "in-memory", args: ["echoArgv", ...argv] }),
      missing: () => ({ command: "missing", args: [] }),
    },
  };
});
