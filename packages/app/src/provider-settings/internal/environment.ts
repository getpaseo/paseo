// A provider's environment variables in config.json: what may be saved, and how it is written.
import { askProviderInstallationAgain } from "@/data/provider-installation";
import { createProviderEntryWriter, type ProviderWriteHost } from "./provider-entry-write";

export type EnvironmentVariables = Record<string, string>;

export interface EnvironmentChange {
  /** The name the variable has, or null for a new one. */
  from: string | null;
  /** The variable as it should be, or null to remove it. */
  to: VariableWrite | null;
}

interface VariableWrite {
  name: string;
  value: string;
  /** The value was left alone, so whatever the host holds when this is written wins. */
  keepStored?: boolean;
}

/** What a variable's two inputs hold. */
export interface VariableDraft {
  name: string;
  value: string;
}

/** A variable's value, or undefined. A name such as `toString` is one every object answers to. */
function readVariable(variables: EnvironmentVariables, name: string): string | undefined {
  return Object.hasOwn(variables, name) ? variables[name] : undefined;
}

/** What the inputs start with: the variable being edited, or nothing to add one. */
export function openVariableDraft(
  variables: EnvironmentVariables,
  from: string | null,
): VariableDraft {
  if (from === null) return { name: "", value: "" };
  return { name: from, value: readVariable(variables, from) ?? "" };
}

export interface VariableDraftInput {
  /** What the host holds now. */
  variables: EnvironmentVariables;
  /** The variable being edited, or null to add one. */
  from: string | null;
  opened: VariableDraft;
  draft: VariableDraft;
  /** The draft has been sent and accepted, or is on its way. */
  submitted: boolean;
}

export interface VariableDraftReading {
  /** What Save writes, or null while there is nothing it may write. */
  change: EnvironmentChange | null;
  /**
   * Why the name is refused. `taken`: the host would keep one value for the two variables.
   * `equals`: a program reads a name up to the first `=`, so it could never read this one.
   */
  nameError: "taken" | "equals" | null;
}

export function readVariableDraft({
  variables,
  from,
  opened,
  draft,
  submitted,
}: VariableDraftInput): VariableDraftReading {
  // A name left alone is written as it was, even one config.json holds with spaces around it.
  const name = draft.name === opened.name ? opened.name : draft.name.trim();
  const nameError = readNameError({ variables, from, name, submitted });
  const changed = from === null || name !== opened.name || draft.value !== opened.value;
  if (name === "" || nameError || !changed) return { change: null, nameError };
  const keepStored = from !== null && draft.value === opened.value;
  return { change: { from, to: { name, value: draft.value, keepStored } }, nameError };
}

function readNameError({
  variables,
  from,
  name,
  submitted,
}: {
  variables: EnvironmentVariables;
  from: string | null;
  name: string;
  submitted: boolean;
}): VariableDraftReading["nameError"] {
  if (name.includes("=")) return "equals";
  // A write reaches the config before its sheet closes, when its own name would read as taken.
  const taken = !submitted && name !== from && Object.hasOwn(variables, name);
  return taken ? "taken" : null;
}

/** A renamed variable keeps its place and a new one goes last. */
function applyChange(
  variables: EnvironmentVariables,
  { from, to }: EnvironmentChange,
  nameTakenMessage: string,
): EnvironmentVariables {
  // A write queued ahead of this one, or another client, may have taken the name since Save.
  if (to && to.name !== from && Object.hasOwn(variables, to.name)) {
    throw new Error(nameTakenMessage);
  }
  const entries = Object.entries(variables);
  const found = entries.findIndex(([name]) => name === from);
  const at = found === -1 ? entries.length : found;
  const replacement: [string, string][] = [];
  if (to) {
    const stored = to.keepStored && from !== null ? readVariable(variables, from) : undefined;
    replacement.push([to.name, stored ?? to.value]);
  }
  entries.splice(at, 1, ...replacement);
  return Object.fromEntries(entries);
}

export interface EnvironmentWriterHost extends ProviderWriteHost {
  /** Said when the name is taken by the time the write runs. */
  nameTakenMessage: string;
}

/** Resolves once the host has stored the change. */
export function createEnvironmentWriter(
  host: EnvironmentWriterHost,
): (change: EnvironmentChange) => Promise<void> {
  // The host replaces `env` whole, so a write sends every variable.
  const write = createProviderEntryWriter<EnvironmentChange>(host, {
    kind: "provider-environment",
    buildPatch: (stored, change) => ({
      env: applyChange(stored?.env ?? {}, change, host.nameTakenMessage),
    }),
  });
  return async (change) => {
    await write(change);
    // A variable such as PATH changes which program runs, and no published setting shows it.
    askProviderInstallationAgain(host.queryClient, host.serverId, host.providerId);
  };
}
