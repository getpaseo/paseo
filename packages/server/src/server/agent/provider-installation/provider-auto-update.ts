import type { Logger } from "pino";
import type { AgentProvider } from "../agent-sdk-types.js";
import type { ProviderInstallations } from "./provider-installations.js";

const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface ProviderAutoUpdaterOptions {
  installations: Pick<ProviderInstallations, "supportsAutoUpdate" | "checkForUpdates" | "update">;
  /** The providers whose settings ask for automatic updates, read on every pass. */
  listProviders: () => AgentProvider[];
  logger: Logger;
  intervalMs?: number;
}

export interface ProviderAutoUpdater {
  /** Checks now, and updates what has a newer release. */
  run(): Promise<void>;
  stop(): void;
}

/** Updates the CLIs of providers that have `autoUpdate` turned on. */
export function createProviderAutoUpdater(
  options: ProviderAutoUpdaterOptions,
): ProviderAutoUpdater {
  const { installations, logger } = options;
  // The releases already tried. An updater that fails, or succeeds without moving the version,
  // is not run again for the same release on every pass.
  const attempted = new Map<AgentProvider, string>();
  let running: Promise<void> | null = null;
  let again = false;

  async function updateIfAvailable(provider: AgentProvider): Promise<void> {
    if (!installations.supportsAutoUpdate(provider)) return;
    const check = await installations.checkForUpdates(provider, { refresh: true });
    if (check?.status !== "available") return;
    const release = (check.versions ?? []).join(",");
    if (attempted.get(provider) === release) return;
    attempted.set(provider, release);
    logger.info({ provider, versions: check.versions }, "Updating provider automatically");
    installations.update(provider);
  }

  async function pass(): Promise<void> {
    const providers = options.listProviders();
    // Turning the setting off and on again is how a user asks for another try.
    for (const provider of attempted.keys()) {
      if (!providers.includes(provider)) attempted.delete(provider);
    }
    for (const provider of providers) {
      try {
        await updateIfAvailable(provider);
      } catch (error) {
        logger.warn({ err: error, provider }, "Automatic provider update check failed");
      }
    }
  }

  function run(): Promise<void> {
    if (running) {
      // Settings changed while checking, so read them once more afterwards.
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await pass();
      } while (again);
      running = null;
    })();
    return running;
  }

  const timer = setInterval(() => void run(), options.intervalMs ?? DEFAULT_INTERVAL_MS);
  timer.unref();

  return { run, stop: () => clearInterval(timer) };
}
