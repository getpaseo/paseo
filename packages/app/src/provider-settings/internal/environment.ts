// A provider's environment variables in config.json: what may be saved, and how it is written.
import { askProviderInstallationAgain } from "@/data/provider-installation";
import { createProviderEntryWriter, type ProviderWriteHost } from "./provider-entry-write";

export type EnvironmentVariables = Record<string, string>;

export interface EnvironmentChange {
  /** The name the variable has, or null for a new one. */
  from: string | null;
  /** The variable as it should be, or null to remove it. */
  to: { name: string; value: string } | null;
}

/** What a variable's two inputs hold. */
export interface VariableDraft {
  name: string;
  value: string;
}

/** What the inputs start with: the variable being edited, or nothing to add one. */
export function openVariableDraft(
  variables: EnvironmentVariables,
  from: string | null,
): VariableDraft {
  return from === null ? { name: "", value: "" } : { name: from, value: variables[from] ?? "" };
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
  /** Another variable has the name. The host would keep one value for the two. */
  nameTaken: boolean;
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
  // A write reaches the config before its sheet closes, when its own name would read as taken.
  const nameTaken = !submitted && name !== from && Object.hasOwn(variables, name);
  const changed = from === null || name !== opened.name || draft.value !== opened.value;
  if (name === "" || nameTaken || !changed) return { change: null, nameTaken };
  // A value left alone is what the host holds now, which another client may have changed.
  const untouched = from !== null && draft.value === opened.value;
  const value = untouched ? (variables[from] ?? draft.value) : draft.value;
  return { change: { from, to: { name, value } }, nameTaken };
}

/** A renamed variable keeps its place and a new one goes last. */
function applyChange(
  variables: EnvironmentVariables,
  { from, to }: EnvironmentChange,
): EnvironmentVariables {
  const entries = Object.entries(variables);
  const found = entries.findIndex(([name]) => name === from);
  const at = found === -1 ? entries.length : found;
  const replacement: [string, string][] = to ? [[to.name, to.value]] : [];
  entries.splice(at, 1, ...replacement);
  return Object.fromEntries(entries);
}

/** Resolves once the host has stored the change. */
export function createEnvironmentWriter(
  host: ProviderWriteHost,
): (change: EnvironmentChange) => Promise<void> {
  // The host replaces `env` whole, so a write sends every variable.
  const write = createProviderEntryWriter<EnvironmentChange>(host, {
    kind: "provider-environment",
    buildPatch: (stored, change) => ({ env: applyChange(stored?.env ?? {}, change) }),
  });
  return async (change) => {
    await write(change);
    // A variable such as PATH changes which program runs, and no published setting shows it.
    askProviderInstallationAgain(host.queryClient, host.serverId, host.providerId);
  };
}
