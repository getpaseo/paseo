import { readLaunchCommand, type LaunchCommandProblem } from "./command-line";
import type { NewCustomCommand } from "./custom-command";

/**
 * The Custom command form for one visit to it. Plain data and commands with no React. See
 * docs/forms.md.
 */

export interface CustomCommandFormHost {
  /** A creation is under way, whichever step or opening started it. */
  creating: boolean;
}

export interface CustomCommandFormState {
  creating: boolean;
  canCreate: boolean;
  /** What is wrong with the command, once the user has tried to create with it. */
  problem: LaunchCommandProblem | null;
}

/** Adds the provider, and resolves with its ID, or null when nothing was added. */
export type AddCustomCommand = (provider: NewCustomCommand) => Promise<string | null>;

export interface CustomCommandFormModel {
  getState(): CustomCommandFormState;
  subscribe(listener: () => void): () => void;
  applyHost(host: CustomCommandFormHost): void;
  setName(name: string): void;
  setCommand(command: string): void;
  /**
   * Creates the provider. Resolves with its ID, or null when nothing was added, as when the command
   * could not run.
   */
  submit(add: AddCustomCommand): Promise<string | null>;
}

interface Inputs extends CustomCommandFormHost {
  name: string;
  command: string;
  problem: LaunchCommandProblem | null;
}

export function openCustomCommandForm(host: CustomCommandFormHost): CustomCommandFormModel {
  const listeners = new Set<() => void>();
  let inputs: Inputs = { creating: host.creating, name: "", command: "", problem: null };

  function derive(): CustomCommandFormState {
    const { creating, name, command, problem } = inputs;
    const canCreate = name.trim() !== "" && command.trim() !== "" && !creating;
    return { creating, canCreate, problem };
  }

  let state = derive();

  function publish(next: Partial<Inputs>): void {
    inputs = { ...inputs, ...next };
    state = derive();
    for (const listener of listeners) listener();
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    applyHost({ creating }) {
      if (creating !== inputs.creating) publish({ creating });
    },
    setName: (name) => publish({ name }),
    setCommand: (command) => publish({ command, problem: null }),
    async submit(add) {
      const launch = readLaunchCommand(inputs.command);
      if (!state.canCreate || launch.status === "empty") return null;
      if (launch.status === "invalid") {
        publish({ problem: launch.problem });
        return null;
      }
      return add({ name: inputs.name, command: launch.argv });
    },
  };
}
