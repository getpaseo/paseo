import { createNodePtyBackend } from "../pty/index.js";
import { createTerminalManager, type LocalTerminalManager } from "../terminal-manager.js";
import {
  createTerminal,
  type CreateTerminalOptions,
  type LocalTerminalSession,
} from "../terminal.js";

const sharedNodePtyBackend = createNodePtyBackend();

export type CreateNodePtyTerminalOptions = Omit<CreateTerminalOptions, "ptyBackend"> & {
  ptyBackend?: CreateTerminalOptions["ptyBackend"];
};

export function createNodePtyTerminal(
  options: CreateNodePtyTerminalOptions,
): Promise<LocalTerminalSession> {
  return createTerminal({ ptyBackend: sharedNodePtyBackend, ...options });
}

export function createNodePtyTerminalManager(): LocalTerminalManager {
  return createTerminalManager({ ptyBackend: sharedNodePtyBackend });
}
