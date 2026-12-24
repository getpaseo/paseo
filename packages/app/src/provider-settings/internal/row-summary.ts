import type { ProviderInstallationRead } from "@/components/provider-installation";
import type { ProviderInstallationState } from "@/components/provider-installation-section";
import { filterSelectableModels } from "@/provider-selection/model-catalog";
import { readMissingSecret } from "./instance-settings";
import type { ProviderEntry } from "./provider-config";

/** What a provider's list row says under its name. */
export type RowSummary =
  /** Not known yet; the row holds the line's space. */
  | { kind: "pending" }
  | { kind: "ready"; version: string | null; models: number }
  | { kind: "updateAvailable"; version: string | null }
  | { kind: "updating"; target: string | null }
  /** The provider or its last update failed. A null message has no detail to show. */
  | { kind: "failing"; message: string | null }
  /** Cannot run until this required secret is set. */
  | { kind: "secretRequired"; field: string }
  | { kind: "notInstalled" }
  | { kind: "disabled" };

type InstallationFacts = Pick<ProviderInstallationRead, "state" | "updates" | "action">;

/**
 * One line per provider, from the snapshot and the installation read. A running update leads
 * because the user just started it; then whatever keeps the provider from running, where a missing
 * CLI is not a fault; then the version and update state once the host has answered.
 */
export function readRowSummary(entry: ProviderEntry, facts: InstallationFacts): RowSummary {
  return (
    readRunningUpdate(facts) ??
    readBlocker(entry, facts.state, readMissingSecret(entry.instanceSettings)) ??
    readFailedUpdate(facts) ??
    readSettled(entry, facts)
  );
}

function readRunningUpdate({ updates, action }: InstallationFacts): RowSummary | null {
  if (!action || !(action.starting || action.current?.operation.status === "running")) return null;
  const updateCheck = updates.status === "ready" ? updates.updateCheck : null;
  const versions = updateCheck?.status === "available" ? updateCheck.versions : undefined;
  return { kind: "updating", target: versions?.length === 1 ? versions[0] : null };
}

/**
 * What keeps the provider from running, or null. The list row and the page's status line both read
 * it, so the two never disagree.
 */
export function readBlocker(
  entry: ProviderEntry,
  state: ProviderInstallationState,
  missingSecret: string | null,
): Extract<
  RowSummary,
  { kind: "notInstalled" | "disabled" | "secretRequired" | "failing" }
> | null {
  // A missing CLI wins over Disabled, so the row offers no switch that turning on would take away.
  // Without an inspection a disabled provider is only Disabled: the host never probes it.
  const inspection = state.status === "ready" ? state.installation?.inspection : undefined;
  if (inspection?.status === "not_installed") return { kind: "notInstalled" };
  if (!entry.enabled) return { kind: "disabled" };
  if (entry.status === "unavailable") return { kind: "notInstalled" };
  if (entry.status === "error") {
    if (missingSecret !== null) return { kind: "secretRequired", field: missingSecret };
    return { kind: "failing", message: entry.error?.trim() || null };
  }
  return null;
}

function readFailedUpdate({ action }: InstallationFacts): RowSummary | null {
  const operation = action?.current?.operation;
  if (operation?.status === "failed") {
    return { kind: "failing", message: operation.message.trim() || null };
  }
  return null;
}

function readSettled(entry: ProviderEntry, { state, updates }: InstallationFacts): RowSummary {
  const models = filterSelectableModels(entry.models ?? null)?.length ?? 0;
  // The last count stays while the provider is probed again; only a first probe holds the line.
  if (state.status === "loading" || (entry.status === "loading" && models === 0)) {
    return { kind: "pending" };
  }
  const inspection = state.status === "ready" ? state.installation?.inspection : undefined;
  const version = inspection?.status === "installed" ? (inspection.version ?? null) : null;
  const updateCheck = updates.status === "ready" ? updates.updateCheck : null;
  if (updateCheck?.status === "available") return { kind: "updateAvailable", version };
  return { kind: "ready", version, models };
}

/** A provider that is not installed has nothing to switch: the picker leaves it out already. */
export function rowHasSwitch(summary: RowSummary): boolean {
  return summary.kind !== "notInstalled";
}
