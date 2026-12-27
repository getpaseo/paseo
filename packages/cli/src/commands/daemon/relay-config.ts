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

interface RelayEdit {
  field: string;
  edit: ConfigEdit;
  home: string;
  target: DaemonTarget;
}

/**
 * Writes one `daemon config` edit of a relay setting by the rules the daemon applies to the same
 * change: addresses are saved as `host:port` with their TLS setting, and a setting that the running
 * daemon takes from its environment or flags is refused. Returns false for any other field.
 */
export async function editRelayConfig({ field, edit, home, target }: RelayEdit): Promise<boolean> {
  const change = relayChange(field, edit);
  if (!change) return false;
  try {
    assertRelayChangeUnlocked(change, await readRunningLocks(target));
    // The address rules also write its TLS setting, so an address is saved with the whole section.
    if (change.endpoint !== undefined || change.publicEndpoint !== undefined) {
      const saved = readPersistedConfig(home).daemon?.relay ?? {};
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
      message: `Invalid ${field} ${JSON.stringify(change.endpoint ?? change.publicEndpoint)}. ${error.message}.`,
    };
  }
  return true;
}

/** The change `edit` makes, or null when it is not a relay setting that launch overrides own. */
function relayChange(field: string, edit: ConfigEdit): RelaySettingsChange | null {
  const value = "value" in edit ? edit.value : null;
  // The lock rules only ask which settings a change touches, so an unset switch counts as false.
  const enabled = value === true;
  switch (field) {
    case "daemon.relay.enabled":
      return { enabled };
    case "daemon.relay.useTls":
      return { useTls: enabled };
    case "daemon.relay.publicUseTls":
      return { publicUseTls: enabled };
    case "daemon.relay.endpoint":
      return value === null || typeof value === "string" ? { endpoint: value } : null;
    case "daemon.relay.publicEndpoint":
      return value === null || typeof value === "string" ? { publicEndpoint: value } : null;
    default:
      return null;
  }
}

/** What the running daemon reports as locked. A stopped daemon has no launch overrides yet. */
async function readRunningLocks(target: DaemonTarget): Promise<RelayLocks> {
  let client;
  try {
    client = await connectToDaemon({ target, timeout: 1_500 });
    const { relay } = await client.getDaemonStatus({ includeProviders: false, timeout: 1_500 });
    return {
      enabled: relay?.lockedBySource,
      endpoint: relay?.endpointLockedBySource,
      publicEndpoint: relay?.publicEndpointLockedBySource,
    };
  } catch {
    // Saving works without a daemon; the reload that follows reports what was overridden.
    return {};
  } finally {
    await client?.close();
  }
}
