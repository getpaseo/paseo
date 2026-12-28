import { createServerFn } from "@tanstack/react-start";
import { env } from "cloudflare:workers";
import { getWebsiteCacheContext } from "~/cloudflare-cache";
import { resolveCategories } from "./categories";
import {
  loadInstallCounts,
  loadPluginShowcase,
  loadRegistryIndex,
  loadRegistryPlugin,
  type RegistryEnvironment,
} from "./published";

function registryBase(): string {
  return (env as RegistryEnvironment).PLUGINS_REGISTRY_URL ?? "https://getpaseo.github.io/plugins";
}
/** Listed plugins in index order, featured plugin IDs, install counts per window, and the server's clock. */
export const getRegistry = createServerFn({ method: "GET" }).handler(async () => {
  const context = getWebsiteCacheContext();
  const [index, installs] = await Promise.all([
    loadRegistryIndex(registryBase(), context),
    loadInstallCounts(registryBase(), context),
  ]);
  return {
    plugins: index.plugins,
    categories: resolveCategories(index.categories),
    featured: index.featured,
    reviewPolicyUrl: index.registry.reviewPolicyUrl,
    installs,
    now: new Date().toISOString(),
  };
});
export const getRegistryPlugin = createServerFn({ method: "GET" })
  .validator((id: string) => id)
  .handler(({ data }) => loadRegistryPlugin(registryBase(), data, getWebsiteCacheContext()));

/** The registry's size and featured plugins for the landing pages, which never wait on it. */
export const getPluginShowcase = createServerFn({ method: "GET" }).handler(() =>
  loadPluginShowcase(registryBase(), getWebsiteCacheContext()),
);
