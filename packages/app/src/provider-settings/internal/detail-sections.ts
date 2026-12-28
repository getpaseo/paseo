import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type {
  ProviderInstallationState,
  ProviderUpdatesState,
} from "@/components/provider-installation-section";
import { readMissingSecret } from "./instance-settings";
import type { ProviderInstallationRead } from "./use-provider-installation";

/**
 * Which models the page lists. The provider reports its own only while it runs; custom models
 * live in config, so they stay manageable while it fails.
 */
export type ShownModels = "all" | "custom" | null;

export function readShownModels(
  entry: ProviderSnapshotEntry,
  installation: ProviderInstallationState,
): ShownModels {
  const notInstalled =
    entry.status === "unavailable" ||
    (installation.status === "ready" &&
      installation.installation?.inspection?.status === "not_installed");
  if (!entry.enabled || notInstalled) return null;
  return entry.status === "error" ? "custom" : "all";
}

/**
 * The installation the page shows. A provider added from the catalog has no installation the
 * host can report, so when its CLI is missing the page says so with the catalog's install guide.
 * The host's own install link wins over the guide. A host that cannot report installations gets
 * the same row, because the guide is the app's own catalog data.
 */
export function readShownInstallation(input: {
  entry: ProviderSnapshotEntry;
  installation: ProviderInstallationState;
  /** The catalog's install guide for this provider, or null. */
  installGuide: string | null;
}): ProviderInstallationState {
  const { entry, installation, installGuide } = input;
  if (!installGuide) return installation;
  if (installation.status !== "ready" && installation.status !== "unsupported") return installation;
  const reported = installation.status === "ready" ? installation.installation : null;
  if (reported?.installUrl) return installation;
  const notInstalled =
    reported?.inspection?.status === "not_installed" ||
    (!reported?.inspection && entry.enabled && entry.status === "unavailable");
  if (!notInstalled) return installation;
  return {
    status: "ready",
    installation: {
      ...reported,
      inspection: { status: "not_installed" },
      installUrl: installGuide,
    },
  };
}

/**
 * The sections of the page that come and go with a required secret. The page's own settings
 * decide, so they change in the frame of a press; the host's snapshot follows.
 */
export function readDetailSections({
  entry,
  missingSecret,
  installation,
  installGuide,
}: {
  entry: ProviderSnapshotEntry;
  /** The secret that the settings on screen require and do not have, or null. */
  missingSecret: string | null;
  installation: Pick<ProviderInstallationRead, "state" | "updates" | "beforeAsking">;
  installGuide: string | null;
}): {
  installation: ProviderInstallationState;
  updates: ProviderUpdatesState;
  models: ShownModels;
  /** Where Refresh and the last check are: the model list when it lists them, else the status. */
  checkedIn: "models" | "status";
} {
  let { state, updates } = installation;
  if (missingSecret !== null) {
    // The host will refuse to inspect the provider and stop running it.
    state = { status: "unsupported" };
    updates = { status: "hidden" };
  } else if (readMissingSecret(entry.instanceSettings) !== null) {
    ({ state, updates } = installation.beforeAsking);
  }
  const reported = readShownModels(entry, state);
  const models = missingSecret !== null && reported ? "custom" : reported;
  return {
    installation: readShownInstallation({ entry, installation: state, installGuide }),
    updates,
    models,
    checkedIn: models === "all" ? "models" : "status",
  };
}

export type DetailPresence =
  | { kind: "found"; entry: ProviderSnapshotEntry }
  | { kind: "loading" }
  | { kind: "missing" }
  | { kind: "offline" }
  | { kind: "failed"; message: string };

/**
 * Whether the page has a provider to show. A page opened from its URL renders before the host's
 * providers arrive, and its id may name a provider the host no longer has. A provider being
 * removed leaves the list before the removal answers; the page keeps showing it until it closes.
 */
export function readDetailPresence(input: {
  provider: string;
  connected: boolean;
  entries: ProviderSnapshotEntry[] | undefined;
  error: string | null;
  /** The provider a Remove is deleting, as it was when the user confirmed. */
  removing: ProviderSnapshotEntry | null;
}): DetailPresence {
  const entry =
    input.entries?.find((candidate) => candidate.provider === input.provider) ??
    (input.removing?.provider === input.provider ? input.removing : undefined);
  if (entry) return { kind: "found", entry };
  if (!input.connected) return { kind: "offline" };
  if (input.entries) return { kind: "missing" };
  if (input.error) return { kind: "failed", message: input.error };
  return { kind: "loading" };
}
