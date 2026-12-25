import type { ProviderInstallationState } from "@/components/provider-installation-section";
import { readBlocker } from "./row-summary";
import type { ProviderEntry } from "./provider-config";

/** What the status line of a provider's header says. */
export type ProviderStatus =
  | { kind: "removing" }
  | { kind: "checking" }
  | { kind: "available" }
  | { kind: "notInstalled" }
  | { kind: "disabled" }
  /** Cannot run until this required secret is set. */
  | { kind: "secretRequired"; field: string }
  /** The provider failed. `error` is the host's whole message, or null when it gave none. */
  | { kind: "unavailable"; error: string | null };

export function readProviderStatus({
  entry,
  installation,
  missingSecret,
  checking,
  removing,
}: {
  entry: ProviderEntry;
  installation: ProviderInstallationState;
  /** The required secret the page can ask for by name, or null. */
  missingSecret: string | null;
  /** A check is running, whoever asked for it. */
  checking: boolean;
  removing: boolean;
}): ProviderStatus {
  if (removing) return { kind: "removing" };
  if (checking) return { kind: "checking" };
  const blocker = readBlocker(entry, installation, missingSecret);
  if (!blocker) return { kind: "available" };
  if (blocker.kind === "failing") return { kind: "unavailable", error: blocker.message };
  return blocker;
}
