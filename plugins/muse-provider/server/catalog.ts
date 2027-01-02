import type {
  ProviderCatalog,
  ProviderLaunch,
  ProviderMode,
} from "@getpaseo/plugin/server/provider";
import type { z } from "zod";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { MspConnection } from "./connection.js";
import { catalogSchema, effortSchema } from "./wire.js";

export const modes: ProviderMode[] = [
  {
    id: "onRequest",
    label: "Default",
    icon: "ShieldCheck",
    colorTier: "safe",
    permissionTier: "safe",
  },
  {
    id: "promptUnmatched",
    label: "Ask",
    icon: "ShieldAlert",
    colorTier: "moderate",
    permissionTier: "moderate",
  },
  {
    id: "denyUnmatched",
    label: "Strict",
    icon: "ShieldCheck",
    colorTier: "safe",
    permissionTier: "safe",
  },
  {
    id: "allowAll",
    label: "Full access",
    icon: "ShieldOff",
    colorTier: "dangerous",
    permissionTier: "dangerous",
    isUnattended: true,
  },
];
export const efforts = effortSchema.options.filter((effort) => effort !== "none");

export function launchKey(launch: ProviderLaunch): string {
  // Hash values so credential-dependent cache identity never exposes credentials.
  const routingKeys = Object.keys(launch.env)
    .filter((key) => /^(META_|MUSE_|XDG_|HOME$|PATH$|HTTP_PROXY$|HTTPS_PROXY$|NO_PROXY$)/.test(key))
    .sort();
  const environment = routingKeys.map((key) => [key, launch.env[key]]);
  return createHash("sha256")
    .update(JSON.stringify([launch.command, launch.args, environment]))
    .digest("hex");
}

const CATALOG_ATTEMPTS = 8;
const CATALOG_RETRY_DELAY_MS = 500;
// Total wall-clock budget for one discovery read, comfortably under the
// daemon's 120s catalog refresh deadline even if every attempt is slow.
const CATALOG_BUDGET_MS = 30_000;
const CATALOG_STARTUP_TIMEOUT_MS = 10_000;

export class Catalog {
  private readonly cache = new Map<string, { expires: number; catalog: ProviderCatalog }>();
  private readonly hosts = new Set<MspConnection>();
  private readonly retryAbort = new AbortController();
  private closed = false;
  async read(launch: ProviderLaunch): Promise<ProviderCatalog> {
    if (this.closed) throw new Error("Muse catalogue is closed");
    const key = launchKey(launch);
    const cached = this.cache.get(key);
    if (cached && cached.expires > Date.now()) return cached.catalog;
    // Muse can answer model/list with an empty bundled catalog while its provider
    // catalog is still being fetched (observed on Muse 1.5.5). Retry with a fresh
    // host, which re-reads the catalog snapshot, instead of presenting — and
    // caching — an empty picker. Errors still fail fast, as before.
    const deadline = Date.now() + CATALOG_BUDGET_MS;
    let lastCatalog: ProviderCatalog | undefined;
    for (let attempt = 1; ; attempt++) {
      if (this.closed) throw new Error("Muse catalogue is closed");
      if (attempt > 1 && Date.now() >= deadline && lastCatalog) return lastCatalog;
      const catalog = await this.readOnce(launch, deadline - Date.now());
      lastCatalog = catalog;
      if (this.closed) throw new Error("Muse catalogue is closed");
      if (catalog.models.length > 0) {
        if (this.cache.size >= 8) this.cache.delete(this.cache.keys().next().value!);
        this.cache.set(key, { expires: Date.now() + 60000, catalog });
        return catalog;
      }
      if (attempt >= CATALOG_ATTEMPTS || Date.now() >= deadline) return catalog;
      const remainingMs = Math.max(0, deadline - Date.now());
      try {
        await delay(Math.min(CATALOG_RETRY_DELAY_MS, remainingMs), undefined, {
          signal: this.retryAbort.signal,
        });
      } catch {
        throw new Error("Muse catalogue is closed");
      }
    }
  }
  private async readOnce(launch: ProviderLaunch, budgetMs: number): Promise<ProviderCatalog> {
    const host = new MspConnection({
      launch,
      timeoutMs: Math.min(5000, Math.max(1, budgetMs)),
      startupTimeoutMs: Math.min(CATALOG_STARTUP_TIMEOUT_MS, Math.max(1, budgetMs)),
    });
    this.hosts.add(host);
    try {
      await host.initialize();
      const response = await host.request("model/list", {}, catalogSchema);
      return presentCatalog(response);
    } finally {
      await host.close();
      this.hosts.delete(host);
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    this.retryAbort.abort();
    this.cache.clear();
    await Promise.all([...this.hosts].map((host) => host.close()));
  }
}

export function presentCatalog(response: z.infer<typeof catalogSchema>): ProviderCatalog {
  const models = response.models.map((model) => {
    const supported = model.variants.length > 0 ? model.variants : efforts;
    return {
      id: model.modelId,
      label: model.displayLabel,
      isDefault: model.isDefault,
      contextWindowMaxTokens: model.contextLimit ?? undefined,
      thinkingOptions: supported.map((id) => ({
        id,
        label: id,
        isDefault: id === model.defaultReasoningEffort,
      })),
      defaultThinkingOptionId: model.defaultReasoningEffort ?? undefined,
      metadata: { providerId: model.providerId },
    };
  });
  const defaultModel = models.find((model) => model.isDefault);
  return {
    models,
    modes,
    defaultMode: "onRequest",
    defaultModel: defaultModel?.id,
  };
}
