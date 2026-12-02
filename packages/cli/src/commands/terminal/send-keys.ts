import type { Command } from "commander";
import { terminalIoResult } from "./schema.js";
import {
  connectTerminalClient,
  resolveTerminalId,
  toTerminalCommandError,
  type TerminalCommandOptions,
} from "./shared.js";

export interface TerminalSendKeysOptions extends TerminalCommandOptions {
  literal?: boolean;
}

export async function runSendKeysCommand(
  terminalId: string,
  keys: string[],
  options: TerminalSendKeysOptions,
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

    const terminal = client.terminals.ref(resolvedId);
    const keysSent = options.literal ? terminal.write(keys.join("")) : terminal.sendKeys(keys);

    return terminalIoResult({ terminalId: resolvedId, keysSent });
  } catch (err) {
    throw toTerminalCommandError("TERMINAL_SEND_KEYS_FAILED", "send terminal keys", err);
  } finally {
    await close().catch(() => {});
  }
}
