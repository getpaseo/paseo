import { getContributors } from "~/get-contributors";
import { getPluginShowcase } from "~/plugins";

/**
 * Starts what the landing pages stream in after they render. Neither one holds the page back, and
 * a source that fails resolves to null, so its section renders without it.
 */
export function loadLandingData() {
  return {
    plugins: getPluginShowcase().catch(() => null),
    contributors: getContributors().catch(() => null),
  };
}

export type LandingData = ReturnType<typeof loadLandingData>;
