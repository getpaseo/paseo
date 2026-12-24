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
  namesSecret,
  checking,
  removing,
}: {
  entry: ProviderEntry;
  installation: ProviderInstallationState;
  /** The page can set the provider's secrets, so it may ask for a missing one by name. */
  namesSecret: boolean;
  /** This page's Check again is running. */
  checking: boolean;
  removing: boolean;
}): ProviderStatus {
  if (removing) return { kind: "removing" };
  if (checking || entry.status === "loading") return { kind: "checking" };
  const blocker = readBlocker(
    namesSecret ? entry : { ...entry, instanceSettings: undefined },
    installation,
  );
  if (!blocker) return { kind: "available" };
  if (blocker.kind === "failing") return { kind: "unavailable", error: blocker.message };
  return blocker;
}
