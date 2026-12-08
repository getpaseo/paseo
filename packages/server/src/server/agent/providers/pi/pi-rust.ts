import { execCommand } from "../../../../utils/spawn.js";
import {
  createProviderEnvSpec,
  type ProviderRuntimeSettings,
} from "../../provider-launch-config.js";
import { fetchReleaseField, type LatestReleaseLookup } from "../release-check.js";
import type { InstalledCli } from "../cli-installation.js";

export const PI_RUST_INSTALL_URL = "https://pi-rust.com/install/";

/**
 * pi-rust answers `doctor --json` with a report that names its own target, such as
 * `aarch64-apple-darwin`. Upstream pi has no `doctor` command, so a report that parses as
 * JSON with both a version and a target is only ever pi-rust's answer.
 */
export function isPiRustDoctorReport(value: unknown): value is { version: string; target: string } {
  if (!value || typeof value !== "object") return false;
  const report = value as Record<string, unknown>;
  return typeof report.version === "string" && typeof report.target === "string";
}

/**
 * Detects pi-rust by asking it what it is. A missing or unusable `doctor` answer means the
 * installed CLI is upstream pi (or another pi-compatible fork), never pi-rust.
 */
export async function readPiRustDoctor(input: {
  cli: InstalledCli;
  runtimeSettings?: ProviderRuntimeSettings;
  signal: AbortSignal;
}): Promise<boolean> {
  try {
    const { stdout } = await execCommand(
      input.cli.command,
      [...input.cli.args, "doctor", "--json"],
      {
        ...createProviderEnvSpec({ runtimeSettings: input.runtimeSettings }),
        timeout: 15_000,
        signal: input.signal,
      },
    );
    return isPiRustDoctorReport(JSON.parse(stdout));
  } catch {
    return false;
  }
}

/** The release pi-rust's own installer installs, from the GitHub releases page. */
export const lookupLatestPiRustRelease: LatestReleaseLookup = async ({ signal }) => {
  const tag = await fetchReleaseField({
    url: "https://api.github.com/repos/yannelli/pi-rust/releases/latest",
    field: "tag_name",
    signal,
  });
  return tag.replace(/^v/i, "");
};
