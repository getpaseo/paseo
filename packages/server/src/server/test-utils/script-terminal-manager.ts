import type { TerminalManager } from "../../terminal/terminal-manager.js";
import type { TerminalSession } from "../../terminal/terminal.js";

export interface StubCreateTerminalCall {
  cwd: string;
  name?: string;
  title?: string;
  env?: Record<string, string>;
}

export interface StubScriptTerminalRecord {
  id: string;
  triggerExit: (exitCode: number) => void;
  triggerCommandFinished: (exitCode: number) => void;
  sentInputs: string[];
}

export interface StubScriptTerminalManagerHooks {
  beforeCreateTerminal?: (options: StubCreateTerminalCall) => Promise<void>;
  killedTerminalIds?: string[];
}

export function createStubScriptTerminalManager(
  createTerminalCalls: StubCreateTerminalCall[],
  terminalRecords: StubScriptTerminalRecord[] = [],
  hooks?: StubScriptTerminalManagerHooks,
): TerminalManager {
  let terminalCounter = 0;
  const sessionsById = new Map<
    string,
    { session: TerminalSession; exit: (code: number) => void }
  >();

  return {
    async getTerminals() {
      return [];
    },
    async createTerminal(options: StubCreateTerminalCall): Promise<TerminalSession> {
      createTerminalCalls.push(options);
      await hooks?.beforeCreateTerminal?.(options);
      terminalCounter += 1;
      const terminalId = `term-${terminalCounter}`;
      let exitHandler: ((info: { exitCode: number | null }) => void) | null = null;
      let commandFinishedHandler: ((info: { exitCode: number | null }) => void) | null = null;
      const sentInputs: string[] = [];
      const triggerExit = (exitCode: number) => {
        exitHandler?.({ exitCode });
      };
      terminalRecords.push({
        id: terminalId,
        sentInputs,
        triggerCommandFinished: (exitCode) => {
          commandFinishedHandler?.({ exitCode });
        },
        triggerExit,
      });

      const session: TerminalSession = {
        id: terminalId,
        name: options.name ?? "Terminal",
        cwd: options.cwd,
        send: (message) => {
          if (message.type === "input") {
            sentInputs.push(message.data);
          }
        },
        subscribe: () => () => {},
        onExit: (handler) => {
          exitHandler = handler;
          return () => {
            if (exitHandler === handler) {
              exitHandler = null;
            }
          };
        },
        onCommandFinished: (handler) => {
          commandFinishedHandler = handler;
          return () => {
            if (commandFinishedHandler === handler) {
              commandFinishedHandler = null;
            }
          };
        },
        hasOutput: () => true,
        kill: () => {},
        onTitleChange: () => () => {},
        onActivityChange: () => () => {},
        getSize: () => ({ rows: 1, cols: 1 }),
        getTitle: () => undefined,
        getActivity: () => null,
        setActivity: () => {},
        getExitInfo: () => null,
        killAndWait: async () => {},
      };
      sessionsById.set(terminalId, { session, exit: triggerExit });
      return session;
    },
    registerCwdEnv() {},
    getTerminal(id) {
      return sessionsById.get(id)?.session;
    },
    async getTerminalState() {
      return null;
    },
    async setTerminalTitle() {
      return false;
    },
    async setTerminalActivity() {
      return false;
    },
    killTerminal() {},
    async killTerminalAndWait(id) {
      hooks?.killedTerminalIds?.push(id);
      const entry = sessionsById.get(id);
      sessionsById.delete(id);
      entry?.exit(143);
    },
    async captureTerminal() {
      return { lines: [], totalLines: 0 };
    },
    listDirectories() {
      return [];
    },
    killAll() {},
    subscribeTerminalsChanged() {
      return () => {};
    },
    subscribeTerminalActivity() {
      return () => {};
    },
  };
}
