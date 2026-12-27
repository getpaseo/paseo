import { spawnProcess } from "@getpaseo/plugin/server";
import type {
  ProviderInstallation,
  ProviderInstallationLaunch,
  ProviderUpdateContext,
  ProviderUpdateResult,
} from "@getpaseo/plugin/server/provider";
import { isWrapperLaunch } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { agyArgs, isAtLeast, readAgyVersion } from "./agy-cli.js";

/** Where agy's own updater looks. antigravity.google/api/releases.json lags it by several releases. */
const MANIFESTS_URL =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const manifestPlatforms: Partial<Record<string, string>> = {
  darwin: "darwin",
  linux: "linux",
  win32: "windows",
};
const manifestArchitectures: Partial<Record<string, string>> = { arm64: "arm64", x64: "amd64" };
const manifestSchema = z.object({ version: z.string().min(1) });

export async function readLatestAgyVersion(input: {
  platform: string;
  arch: string;
  signal: AbortSignal;
  fetch: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
}): Promise<string> {
  const platform = manifestPlatforms[input.platform];
  const arch = manifestArchitectures[input.arch];
  if (!platform || !arch) {
    throw new Error(`Antigravity publishes no CLI for ${input.platform} ${input.arch}`);
  }
  const response = await input.fetch(`${MANIFESTS_URL}/${platform}_${arch}.json`, {
    signal: input.signal,
  });
  if (!response.ok) throw new Error(`the update server returned ${response.status}`);
  const manifest = manifestSchema.safeParse(await response.json());
  if (!manifest.success) throw new Error("the update server named no version");
  return manifest.data.version;
}

/** Runs `agy update` and passes its output through unchanged. */
function runUpdate(
  launch: ProviderInstallationLaunch,
  { report, signal }: Pick<ProviderUpdateContext, "report" | "signal">,
): Promise<ProviderUpdateResult> {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(launch.command, agyArgs(launch, ["update"]), {
      env: launch.env,
      stdio: ["ignore", "pipe", "pipe"],
      signal,
    });
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (text: string) => report({ type: "stdout", text }));
    child.stderr?.on("data", (text: string) => report({ type: "stderr", text }));
    child.once("error", reject);
    child.once("close", (code, stoppedBy) => {
      if (code === 0) {
        resolve({
          status: "succeeded",
          message:
            "Antigravity is updated. New agents use the new version; running agents keep theirs until restarted.",
        });
        return;
      }
      const outcome = code === null ? `stopped by ${stoppedBy}` : `exited with code ${code}`;
      resolve({ status: "failed", message: `agy update ${outcome}` });
    });
  });
}

export function createAntigravityInstallation({
  latestVersion = (signal) =>
    readLatestAgyVersion({ platform: process.platform, arch: process.arch, signal, fetch }),
}: { latestVersion?: (signal: AbortSignal) => Promise<string> } = {}): ProviderInstallation {
  return {
    installUrl: "https://antigravity.google/docs/getting-started?tab=cli",
    async inspect({ launch, signal }) {
      if (!launch?.resolved) return { status: "not_installed" };
      const version = await readAgyVersion(launch, signal);
      return version ? { status: "installed", version } : { status: "installed" };
    },
    async checkForUpdates({ installedVersion, signal }) {
      let latest: string;
      try {
        latest = await latestVersion(signal);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return {
          status: "unknown",
          message: `Could not read the latest Antigravity CLI version: ${reason}`,
        };
      }
      const current = isAtLeast(installedVersion ?? "", latest);
      if (current === null) {
        return { status: "unknown", message: "Could not compare Antigravity CLI versions" };
      }
      return current ? { status: "current" } : { status: "available", versions: [latest] };
    },
    async update({ launch, report, signal }) {
      if (!launch?.resolved) return { status: "failed", message: "Antigravity is not installed" };
      // A wrapper decides what its arguments mean, so `update` may not reach agy.
      if (isWrapperLaunch({ launch, expectedBinary: "agy" })) {
        return {
          status: "failed",
          message:
            "Antigravity runs through a custom command, so Paseo cannot update it. Run `agy update` where agy is installed.",
        };
      }
      return runUpdate(launch, { report, signal });
    },
  };
}
