import { parseSafeInteger } from "../../utils/integer.js";
import type { Command } from "commander";
import { renderErrorAsync, toCommandError } from "../../output/render-async.js";
import { extractOutputOptions } from "../../output/with-output.js";
import {
  connectTerminalClient,
  resolveTerminalId,
  toTerminalCommandError,
  writeStructuredTerminalOutput,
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
): Promise<void> {
  const outputOptions = extractOutputOptions(options);
  try {
    const payload = await executeCaptureCommand(terminalId, options);
    if (outputOptions.format !== "table") {
      await writeStructuredTerminalOutput(outputOptions.format, {
        terminalId: payload.terminalId,
        lines: payload.lines,
        totalLines: payload.totalLines,
      });
      return;
    }

    if (payload.lines.length > 0) {
      process.stdout.write(payload.lines.join("\n") + "\n");
    }
  } catch (err) {
    const output = await renderErrorAsync(toCommandError(err), outputOptions);
    process.stderr.write(output + "\n");
    process.exit(1);
  }
}

async function executeCaptureCommand(
  terminalId: string,
  options: TerminalCaptureOptions,
): Promise<{ terminalId: string; lines: string[]; totalLines: number }> {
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

    return await client.terminals.ref(resolvedId).capture({
      ...(start === undefined ? {} : { start }),
      ...(end === undefined ? {} : { end }),
      stripAnsi: !options.ansi,
    });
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

  const parsed = parseSafeInteger(value, { signed: true });
  if (parsed === undefined) {
    throw {
      code: "INVALID_LINE_NUMBER",
      message: `Invalid ${flag} value: ${value}`,
      details: "Use an integer line number.",
    };
  }
  return parsed;
}
