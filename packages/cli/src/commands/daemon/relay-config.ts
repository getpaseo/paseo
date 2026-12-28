import { readDaemonInstance } from "@getpaseo/server/daemon-control";
import {
  applyRelaySettingsChange,
  assertRelayChangeUnlocked,
  editPersistedConfig,
  readPersistedConfig,
  RelaySettingsError,
  type RelayLocks,
  type RelaySettingsChange,
} from "@getpaseo/server/configuration";
import { connectToDaemon } from "../../utils/client.js";
import type { DaemonTarget } from "../../utils/daemon-target.js";

export type ConfigEdit = { value: unknown } | { unset: true };

interface ConfigFieldEdit {
  field: string;
  edit: ConfigEdit;
  home: string;
}

interface RelayEdit extends ConfigFieldEdit {
  readLocks: () => Promise<RelayLocks>;
}

interface LockedRelayEdit extends ConfigFieldEdit {
  locks: RelayLocks;
}

type Settings = Record<string, unknown>;

const SWITCHES = ["enabled", "useTls", "publicUseTls"] as const;
const ADDRESSES = ["endpoint", "publicEndpoint"] as const;

/**
 * Writes one `daemon config` edit that reaches relay settings, by the rules the daemon applies to the
 * same change: an address is saved as `host:port` with its TLS setting, and a setting that the running
 * daemon takes from its environment or flags is refused. Returns false for any other edit.
 */
export async function editRelayConfig({
  field,
  edit,
  home,
  readLocks,
}: RelayEdit): Promise<boolean> {
  if (field !== "daemon" && field !== "daemon.relay" && !field.startsWith("daemon.relay.")) {
    return false;
  }
  // Ask before reading the settings, so an edit saved while we wait is not overwritten.
  saveRelayEdit({ field, edit, home, locks: await readLocks() });
  return true;
}

/** Reads and writes without yielding, because an address edit writes the whole relay section. */
function saveRelayEdit({ field, edit, home, locks }: LockedRelayEdit): void {
  // A home without a config.json starts from the defaults, which the save below writes too.
  const saved = readPersistedConfig(home, { defaultsIfMissing: true }).daemon?.relay ?? {};
  const change = touchedSettings(field, edit, saved);
  const address = field === "daemon.relay.endpoint" || field === "daemon.relay.publicEndpoint";
  const value = "value" in edit ? edit.value : null;
  try {
    assertRelayChangeUnlocked(change, locks);
    // The address rules also write its TLS setting, so an address is saved with the whole section.
    if (address && (value === null || typeof value === "string")) {
      editPersistedConfig(home, "daemon.relay", {
        value: applyRelaySettingsChange(saved, change),
      });
    } else {
      editPersistedConfig(home, field, edit);
    }
  } catch (error) {
    if (!(error instanceof RelaySettingsError)) throw error;
    if (error.code === "config_locked_by_launch") {
      throw { code: "CONFIG_LOCKED_BY_LAUNCH", message: `${error.message} Nothing was saved.` };
    }
    throw {
      code: "INVALID_RELAY_ENDPOINT",
      message: `Invalid ${field} ${JSON.stringify(value)}. ${error.message}.`,
    };
  }
}

/**
 * The relay settings `edit` touches: the one it names, or those a section edit changes. An address
 * that the edit removes is null. The lock rules ignore a switch's value, so a removed one is false.
 */
function touchedSettings(field: string, edit: ConfigEdit, saved: Settings): RelaySettingsChange {
  const value = "value" in edit ? edit.value : null;
  let touched: Settings;
  if (field.startsWith("daemon.relay.")) {
    touched = { [field.slice("daemon.relay.".length)]: value };
  } else {
    const section = field === "daemon" ? asSettings(value).relay : value;
    const next = asSettings(section);
    touched = Object.fromEntries(
      [...SWITCHES, ...ADDRESSES]
        .filter((key) => saved[key] !== next[key])
        .map((key) => [key, next[key]]),
    );
  }

  const change: RelaySettingsChange = {};
  for (const key of SWITCHES) {
    if (key in touched) change[key] = touched[key] === true;
  }
  for (const key of ADDRESSES) {
    const address = touched[key];
    if (key in touched) change[key] = typeof address === "string" ? address : null;
  }
  return change;
}

function asSettings(value: unknown): Settings {
  return value && typeof value === "object" ? (value as Settings) : {};
}

/** The locks of the daemon running on `home`. Without one, nothing overrides the saved settings. */
export async function readRunningLocks(home: string, target: DaemonTarget): Promise<RelayLocks> {
  const instance = await readDaemonInstance(home);
  if (!instance?.listen) return {};
  let client;
  try {
    client = await connectToDaemon({ target });
    const { relay } = await client.getDaemonStatus({ includeProviders: false, timeout: 10_000 });
    return {
      enabled: relay?.lockedBySource,
      endpoint: relay?.endpointLockedBySource,
      publicEndpoint: relay?.publicEndpointLockedBySource,
    };
  } catch (error) {
    throw {
      code: "CONFIG_LOCKS_UNKNOWN",
      message: `Could not ask the running daemon which relay settings its environment or flags set, so nothing was saved: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    await client?.close();
  }
}
