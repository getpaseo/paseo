import type { Command } from "commander";
import { isHumanOutput } from "../../output/index.js";
import { terminalIoResult } from "./schema.js";
import {
  connectTerminalClient,
  resolveTerminalId,
  toTerminalCommandError,
  type TerminalCommandOptions,
} from "./shared.js";

export interface TerminalCaptureOptions extends TerminalCommandOptions {
  start?: string;
  end?: string;
  scrollback?: boolean;
  ansi?: boolean;
}

export async function runCaptureCommand(
  terminalId: string,
  options: TerminalCaptureOptions,
  _command: Command,
) {
  const { client, close } = await connectTerminalClient(options.daemonTarget);

  try {
    const resolvedId = await resolveTerminalId(client, terminalId);
    if (!resolvedId) {
      throw {
        code: "TERMINAL_NOT_FOUND",
        message: `No terminal found matching: ${terminalId}`,
        details: "Use `paseo terminal ls --all` to list available terminals.",
      };
    }

    const start = options.scrollback ? 0 : parseLineNumber("--start", options.start);
    const end = parseLineNumber("--end", options.end);

    const capture = await client.terminals.ref(resolvedId).capture({
      ...(start === undefined ? {} : { start }),
      ...(end === undefined ? {} : { end }),
      stripAnsi: !options.ansi,
    });
    const { lines, totalLines } = capture;
    // A single empty captured line still writes a newline in plain text.
    if (isHumanOutput(options) && lines.length > 0) {
      process.stdout.write(lines.join("\n") + "\n");
    }
    return terminalIoResult({ terminalId: capture.terminalId, lines, totalLines });
  } catch (err) {
    throw toTerminalCommandError("TERMINAL_CAPTURE_FAILED", "capture terminal output", err);
  } finally {
    await close().catch(() => {});
  }
}

function parseLineNumber(flag: string, value?: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed)) {
    throw {
      code: "INVALID_LINE_NUMBER",
      message: `Invalid ${flag} value: ${value}`,
      details: "Use an integer line number.",
    };
  }
  return parsed;
}
