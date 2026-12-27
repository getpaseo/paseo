import {
  submitCommand,
  typeCommand,
  type CommandField,
  type LaunchCommandProblem,
} from "./command-line";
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
  command: CommandField;
}

export function openCustomCommandForm(host: CustomCommandFormHost): CustomCommandFormModel {
  const listeners = new Set<() => void>();
  let inputs: Inputs = { creating: host.creating, name: "", command: typeCommand("") };

  function derive(): CustomCommandFormState {
    const { creating, name, command } = inputs;
    const canCreate = name.trim() !== "" && command.text.trim() !== "" && !creating;
    return { creating, canCreate, problem: command.problem };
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
    setCommand: (text) => publish({ command: typeCommand(text) }),
    async submit(add) {
      if (!state.canCreate) return null;
      const { field, argv } = submitCommand(inputs.command);
      if (!argv) {
        publish({ command: field });
        return null;
      }
      return add({ name: inputs.name, command: argv });
    },
  };
}
