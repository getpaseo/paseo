import { spawnProcess } from "@getpaseo/plugin/server";
import type {
  ProviderInstallation,
  ProviderLaunch,
  ProviderUpdateCheck,
  ProviderUpdateResult,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import {
  GROK_INSTALL_URL,
  isDirectGrokLaunch,
  isVersionAtLeast,
  parseVersion,
  readGrokVersion,
  runGrok,
} from "./cli.js";

const LATEST_RELEASE_URL = "https://x.ai/cli/unified/latest";
const CLI_CHECK_TIMEOUT_MS = 20_000;
const RELEASE_FETCH_TIMEOUT_MS = 10_000;

const updateCheckSchema = z.object({
  updateAvailable: z.boolean(),
  latestVersion: z.string().min(1).optional(),
  error: z.null().optional(),
});

export interface GrokInstallationOptions {
  fetchImpl?: typeof fetch;
}

function compareReleases(installed: string, latest: string): ProviderUpdateCheck {
  // A prerelease of the listed release is still behind it.
  const behind = !isVersionAtLeast(installed, latest) || installed.startsWith(`${latest}-`);
  if (!behind) return { status: "current" };
  return { status: "available", versions: [latest] };
}

// The CLI refuses to check for other reasons under the same "Grok is not updating" prefix.
const NO_CHANNEL_REFUSAL = "Grok is not updating: config defines no custom channel";

/**
 * `grok update --check` follows the configured channel. Null when config.toml names no channel,
 * which the CLI refuses to check.
 */
async function checkWithCli(
  launch: ProviderLaunch,
  signal: AbortSignal,
): Promise<ProviderUpdateCheck | null> {
  try {
    const stdout = await runGrok(launch, ["update", "--check", "--json"], {
      timeoutMs: CLI_CHECK_TIMEOUT_MS,
      signal,
    });
    const { updateAvailable, latestVersion } = updateCheckSchema.parse(JSON.parse(stdout));
    if (!updateAvailable) return { status: "current" };
    const versions = latestVersion ? [latestVersion] : undefined;
    return { status: "available", versions };
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error;
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes(NO_CHANNEL_REFUSAL)) return null;
    return { status: "unknown", message: `Could not check for Grok Build updates: ${message}` };
  }
}

// Only for a CLI with no channel, which the unified one is then assumed to be on.
async function checkWithReleasePointer(options: {
  installed: string | undefined;
  signal: AbortSignal;
  fetchImpl: typeof fetch;
}): Promise<ProviderUpdateCheck> {
  const { installed, signal, fetchImpl } = options;
  if (!installed) {
    return { status: "unknown", message: "The installed Grok Build version is not readable." };
  }
  try {
    const timeout = AbortSignal.timeout(RELEASE_FETCH_TIMEOUT_MS);
    const requestSignal = AbortSignal.any([signal, timeout]);
    const response = await fetchImpl(LATEST_RELEASE_URL, { signal: requestSignal });
    if (!response.ok) {
      return {
        status: "unknown",
        message: `Grok Build release check returned HTTP ${response.status}.`,
      };
    }
    const latest = parseVersion(await response.text());
    if (!latest) {
      return { status: "unknown", message: "Grok Build release check returned no version." };
    }
    return compareReleases(installed, latest);
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error;
    const message = error instanceof Error ? error.message : String(error);
    return { status: "unknown", message: `Could not check Grok Build releases: ${message}` };
  }
}

export function createGrokInstallation(
  options: GrokInstallationOptions = {},
): ProviderInstallation {
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    installUrl: GROK_INSTALL_URL,
    async inspect({ launch, signal }) {
      if (!launch?.resolved) return { status: "not_installed" };
      const version = await readGrokVersion(launch, signal);
      if (!version) return { status: "installed" };
      return { status: "installed", version };
    },
    async checkForUpdates({ launch, installedVersion, signal }) {
      signal.throwIfAborted();
      if (!launch?.resolved) {
        return { status: "unknown", message: "Grok Build CLI is not installed." };
      }
      const checked = await checkWithCli(launch, signal);
      if (checked) return checked;
      const installed =
        installedVersion ?? (await readGrokVersion(launch, signal).catch(() => undefined));
      return checkWithReleasePointer({ installed, signal, fetchImpl });
    },
    update({ launch, signal, report }): Promise<ProviderUpdateResult> {
      if (!launch?.resolved) {
        return Promise.resolve({ status: "failed", message: "Grok Build CLI is not installed." });
      }
      if (!isDirectGrokLaunch(launch)) {
        return Promise.resolve({
          status: "failed",
          message:
            "Automatic updates require a direct grok command without extra arguments before agent. Update your configured Grok Build CLI manually.",
        });
      }
      const commandLine = `${launch.command} update`;
      report({ type: "message", text: `Running ${commandLine}\n` });
      return new Promise((resolve, reject) => {
        const child = spawnProcess(launch.command, ["update"], {
          env: launch.env,
          stdio: ["ignore", "pipe", "pipe"],
          signal,
        });
        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (text: string) => report({ type: "stdout", text }));
        child.stderr?.on("data", (text: string) => report({ type: "stderr", text }));
        child.once("error", reject);
        child.once("close", (code, exitSignal) => {
          if (code === 0) {
            resolve({
              status: "succeeded",
              message:
                "Grok Build is updated. New agents use the new version; running agents keep theirs until restarted.",
            });
            return;
          }
          const outcome = code === null ? `stopped by ${exitSignal}` : `exited with code ${code}`;
          resolve({ status: "failed", message: `${commandLine} ${outcome}` });
        });
      });
    },
  };
}
