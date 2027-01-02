import type { ProviderStatus, ProviderStatusRequest } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import {
  GROK_INSTALL_URL,
  GROK_SIGN_IN_HINT,
  isVersionAtLeast,
  readGrokVersion,
  runGrok,
} from "./cli.js";
import { hasApiKey } from "./auth.js";

// The first release of the unified CLI, which serves the ACP extensions this provider reads.
const MIN_VERSION = "2.0.0";
const WHOAMI_TIMEOUT_MS = 15_000;
const UPGRADE_HINT =
  "Upgrade with `grok update --channel unified` or `curl -fsSL https://x.ai/cli/unified/install.sh | bash`.";

const whoamiSchema = z.object({ isAuthenticated: z.boolean() });

function unavailable(diagnostic: string): ProviderStatus {
  return { available: false, diagnostic };
}

export async function checkGrokStatus({ launch }: ProviderStatusRequest): Promise<ProviderStatus> {
  if (!launch) {
    return unavailable(`Grok Build CLI was not found. Install it from ${GROK_INSTALL_URL}.`);
  }
  let version: string | undefined;
  try {
    version = await readGrokVersion(launch);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return unavailable(`Could not read the Grok Build version: ${message}`);
  }
  if (!version) {
    return unavailable(`Grok Build CLI did not report its version. ${UPGRADE_HINT}`);
  }
  if (!isVersionAtLeast(version, MIN_VERSION)) {
    return unavailable(`Grok Build ${version} is older than ${MIN_VERSION}. ${UPGRADE_HINT}`);
  }
  if (hasApiKey(launch.env)) {
    return { available: true, diagnostic: "Using an xAI API key" };
  }
  try {
    const stdout = await runGrok(launch, ["whoami", "--format", "json"], {
      timeoutMs: WHOAMI_TIMEOUT_MS,
    });
    const { isAuthenticated } = whoamiSchema.parse(JSON.parse(stdout));
    if (!isAuthenticated) return unavailable(`Grok Build is not signed in. ${GROK_SIGN_IN_HINT}`);
    return { available: true, diagnostic: "Signed in" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return unavailable(`Could not check the Grok Build sign-in: ${message}`);
  }
}
