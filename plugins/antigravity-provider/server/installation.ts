import { spawnProcess } from "@getpaseo/plugin/server";
import type {
  ProviderInstallation,
  ProviderUpdateCheck,
  ProviderUpdateResult,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import {
  invalidateAgyVersionCache,
  isDirectAgyLaunch,
  isVersionAtLeast,
  parseSemverTriplet,
  readAgyVersion,
} from "./agy-cli.js";

export const ANTIGRAVITY_INSTALL_URL = "https://antigravity.google/docs/getting-started?tab=cli";
export const ANTIGRAVITY_MANIFEST_BASE_URL =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";

const DEFAULT_UPDATE_CHECK_TIMEOUT_MS = 10_000;
const UPDATE_SUCCESS_MESSAGE =
  "Antigravity is updated. New agents use the new version; running agents keep theirs until restarted.";

const manifestSchema = z.object({ version: z.string().trim().min(1) });

const manifestTargets: Readonly<Record<string, string>> = {
  "linux:x64": "linux_amd64",
  "linux:arm64": "linux_arm64",
  "darwin:x64": "darwin_amd64",
  "darwin:arm64": "darwin_arm64",
  "win32:x64": "windows_amd64",
  "win32:arm64": "windows_arm64",
};

export interface AntigravityInstallationOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  fetchImpl?: typeof fetch;
  checkTimeoutMs?: number;
}

/** Map a Node platform and architecture to the Antigravity CLI auto-updater manifest target. */
export function antigravityManifestTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  return manifestTargets[`${platform}:${arch}`] ?? null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function fetchLatestManifestVersion(options: {
  target: string;
  signal: AbortSignal;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<{ status: "ok"; version: string } | { status: "unknown"; message: string }> {
  const { target, signal, fetchImpl, timeoutMs } = options;
  const timeoutController = new AbortController();
  const timer = setTimeout(() => {
    timeoutController.abort(new Error("Antigravity update check timed out."));
  }, timeoutMs);
  const requestSignal = AbortSignal.any([signal, timeoutController.signal]);
  const url = `${ANTIGRAVITY_MANIFEST_BASE_URL}/${target}.json`;
  try {
    const response = await fetchImpl(url, { signal: requestSignal });
    if (!response.ok) {
      return {
        status: "unknown",
        message: `Antigravity release manifest returned HTTP ${response.status}.`,
      };
    }
    const parsed = manifestSchema.safeParse(await response.json());
    if (!parsed.success) {
      return {
        status: "unknown",
        message: "Antigravity release manifest did not include a valid version.",
      };
    }
    return { status: "ok", version: parsed.data.version };
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error;
    if (timeoutController.signal.aborted) {
      return { status: "unknown", message: "Antigravity update check timed out." };
    }
    return {
      status: "unknown",
      message: `Could not check Antigravity CLI releases: ${errorMessage(error)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function createAntigravityInstallation(
  options: AntigravityInstallationOptions = {},
): ProviderInstallation {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const fetchImpl = options.fetchImpl ?? fetch;
  const checkTimeoutMs = options.checkTimeoutMs ?? DEFAULT_UPDATE_CHECK_TIMEOUT_MS;

  return {
    installUrl: ANTIGRAVITY_INSTALL_URL,
    async inspect({ launch, signal }) {
      if (!launch?.resolved) return { status: "not_installed" };
      const version = await readAgyVersion(launch, signal);
      return version ? { status: "installed", version } : { status: "installed" };
    },
    async checkForUpdates({ launch, installedVersion, signal }): Promise<ProviderUpdateCheck> {
      signal.throwIfAborted();
      const target = antigravityManifestTarget(platform, arch);
      if (!target) {
        return {
          status: "unknown",
          message: `No Antigravity CLI release manifest is published for ${platform}/${arch}.`,
        };
      }

      let versionText = installedVersion;
      if (versionText === undefined && launch?.resolved) {
        try {
          versionText = await readAgyVersion(launch, signal);
        } catch (error) {
          if (signal.aborted) throw signal.reason ?? error;
          return {
            status: "unknown",
            message: "The installed Antigravity CLI version is not readable.",
          };
        }
      }

      const installed = parseSemverTriplet(versionText ?? "");
      if (!installed) {
        return {
          status: "unknown",
          message: "The installed Antigravity CLI version is not readable.",
        };
      }

      const manifest = await fetchLatestManifestVersion({
        target,
        signal,
        fetchImpl,
        timeoutMs: checkTimeoutMs,
      });
      if (manifest.status === "unknown") return manifest;

      const latest = parseSemverTriplet(manifest.version);
      if (!latest) {
        return {
          status: "unknown",
          message: `Unrecognized Antigravity release ${manifest.version}.`,
        };
      }
      return isVersionAtLeast(installed, latest)
        ? { status: "current" }
        : { status: "available", versions: [manifest.version] };
    },
    update({ launch, signal, report }): Promise<ProviderUpdateResult> {
      if (!launch?.resolved) {
        return Promise.resolve({
          status: "failed",
          message: "Antigravity CLI is not installed.",
        });
      }
      if (!isDirectAgyLaunch(launch)) {
        return Promise.resolve({
          status: "failed",
          message:
            "Automatic updates require a direct agy command without extra arguments before acp. Update your configured Antigravity CLI manually.",
        });
      }
      const commandLine = [launch.command, "update"].join(" ");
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
          invalidateAgyVersionCache();
          if (code === 0) {
            resolve({ status: "succeeded", message: UPDATE_SUCCESS_MESSAGE });
          } else {
            resolve({
              status: "failed",
              message:
                code === null
                  ? `${commandLine} stopped by ${exitSignal}`
                  : `${commandLine} exited with code ${code}`,
            });
          }
        });
      });
    },
  };
}
