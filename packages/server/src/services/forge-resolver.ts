import { LRUCache } from "lru-cache";
import type { ForgeDefinition } from "@getpaseo/protocol/forge-manifest";
import {
  normalizeHost,
  parseGitRemoteLocation,
  type GitRemoteLocation,
} from "@getpaseo/protocol/git-remote";
import { resolveSshHostname, type SshHostnameResolver } from "../utils/ssh-hostname.js";
import { defaultResolveRemoteUrl } from "./forge-cli-command.js";
import type { ForgeService } from "./forge-service.js";
import { defaultForgeRegistry, type ForgeHostMatch, type ForgeRegistry } from "./forge-registry.js";

export interface ForgeResolution {
  /** Registered forge id, e.g. "github" or "gitlab". */
  forge: string;
  /** Remote host the cwd resolves to, e.g. "github.com" or "gitlab.example.com". */
  host: string;
  /** Adapter for {@link forge}, shared across resolutions of the same forge. */
  service: ForgeService;
  /** Registry generation of the adapter used to create {@link service}. */
  adapterRevision: number;
  /** Presentation and terminology owned by the resolved daemon registry. */
  definition: ForgeDefinition;
}

/** Probe a host for a forge id when the name heuristic is inconclusive. */
export type ForgeHostProbe = (host: string) => Promise<string | null>;

export interface CreateForgeResolverOptions {
  registry?: ForgeRegistry;
  resolveRemoteUrl?: (cwd: string) => Promise<string | null>;
  createService?: (forge: string) => ForgeService | null;
  matchHost?: (host: string) => string | null;
  probeForge?: ForgeHostProbe;
  resolveSshHostname?: SshHostnameResolver;
  now?: () => number;
}

export interface ForgeResolver {
  /** Resolve the forge for a working directory, or null when none applies. */
  resolve(cwd: string): Promise<ForgeResolution | null>;
  /** Resolve from a known origin remote URL using only the name heuristic + probe cache. */
  resolveFromRemoteUrl(remoteUrl: string | null): ForgeResolution | null;
  /** Resolve from a known origin remote URL, running the per-host probe when needed. */
  resolveFromRemoteUrlAsync(remoteUrl: string | null): Promise<ForgeResolution | null>;
  /** Resolve a forge directly by hostname (cloud match first, then cached async probe). */
  resolveHost(host: string): Promise<ForgeResolution | null>;
  /** Return the shared adapter instance for a known forge id without probing the network. */
  getService(forge: string): ForgeService | null;
  /**
   * Invalidate every cached adapter's state for a cwd. Routed through the
   * resolver so invalidation hits the same adapter instance the poller reads,
   * regardless of which forge backs the workspace.
   */
  invalidate(cwd: string): void;
  /** Release the registry subscription and dispose the instantiated adapters. */
  dispose(): void;
}

// A positive probe (host IS a known forge) is cached permanently; a negative one
// expires so a CLI installed/authenticated later is picked up without a restart.
const NEGATIVE_PROBE_TTL_MS = 60_000;
// Cap the per-resolver caches: session handlers resolve request-supplied cwds,
// so unbounded Maps would grow for the daemon's lifetime. Distinct hosts/cwds
// are few in practice; LRU eviction keeps the working set without a leak.
const FORGE_RESOLVER_CACHE_MAX = 512;

export function parseRemoteHost(url: string): string | null {
  return parseGitRemoteLocation(url)?.host ?? null;
}

/** Map a remote host through the matchers owned by registered adapters. */
export function forgeForHost(host: string): string | null {
  return defaultForgeRegistry.matchHost(host);
}

export function createForgeResolver(options: CreateForgeResolverOptions = {}): ForgeResolver {
  const registry = options.registry ?? defaultForgeRegistry;
  const resolveRemoteUrl = options.resolveRemoteUrl ?? defaultResolveRemoteUrl;
  const create = options.createService ?? ((forge: string) => registry.create(forge));
  const probeForge = options.probeForge ?? ((host: string) => registry.probeHost(host));
  function classifyHost(host: string): ForgeHostMatch {
    if (!options.matchHost) return registry.classifyHost(host);
    const forge = options.matchHost(host);
    return forge ? { kind: "unique", forge } : { kind: "none" };
  }
  const resolveSsh = options.resolveSshHostname ?? resolveSshHostname;
  const now = options.now ?? Date.now;
  const services = new Map<string, { revision: number; service: ForgeService }>();
  const unsubscribeRegistry = registry.subscribe((change) => {
    const cached = services.get(change.forge);
    if (cached && cached.revision !== registry.adapterRevision(change.forge)) {
      services.delete(change.forge);
    }
    probedForgeByHost.clear();
  });
  // Cache the per-host probe result so the synchronous resolveFromRemoteUrl can
  // reuse a forge discovered by an earlier async resolve. Positive results are
  // permanent; negative ones expire (NEGATIVE_PROBE_TTL_MS) so a CLI installed
  // or authenticated later is picked up without a daemon restart.
  const probedForgeByHost = new LRUCache<
    string,
    { forge: string | null; expiresAt: number | null; registryRevision: number }
  >({ max: FORGE_RESOLVER_CACHE_MAX });
  // Keep SSH-alias resolutions separate from literal host probes so sync
  // resolution preserves the resolved web host (e.g. github.com) and never
  // leaks an SSH alias into non-SSH remotes with the same hostname.
  const probedForgeBySshAlias = new LRUCache<
    string,
    { forge: string | null; host: string; expiresAt: number | null; registryRevision: number }
  >({ max: FORGE_RESOLVER_CACHE_MAX });
  // Coalesce concurrent probes of the same host so "never re-probe" holds under
  // concurrency: callers racing on the same host await one shared probe.
  const inFlightProbes = new Map<
    string,
    { registryRevision: number; identity: symbol; promise: Promise<string | null> }
  >();
  // resolveRemoteUrl spawns `git config` — memoize per cwd so repeated resolve()
  // calls (the PR-status poll hits this every cycle) don't re-spawn it. TTL'd
  // (not permanent, unlike a positive host probe) so a remote added/changed
  // from outside Paseo — `git remote add`/`set-url` run in a terminal — is
  // still picked up within a cycle instead of staying pinned forever; a Paseo
  // git mutation still busts it immediately via invalidate(cwd).
  const remoteUrlByCwd = new LRUCache<
    string,
    { promise: Promise<string | null>; expiresAt: number }
  >({ max: FORGE_RESOLVER_CACHE_MAX });

  function resolveRemoteUrlCached(cwd: string): Promise<string | null> {
    const cached = remoteUrlByCwd.get(cwd);
    if (cached && cached.expiresAt > now()) {
      return cached.promise;
    }
    const pending = resolveRemoteUrl(cwd).catch((error: unknown) => {
      if (remoteUrlByCwd.get(cwd)?.promise === pending) {
        remoteUrlByCwd.delete(cwd);
      }
      throw error;
    });
    remoteUrlByCwd.set(cwd, { promise: pending, expiresAt: now() + NEGATIVE_PROBE_TTL_MS });
    return pending;
  }

  function readFreshProbe(host: string): string | null | undefined {
    const entry = probedForgeByHost.get(host);
    if (!entry) {
      return undefined;
    }
    if (
      entry.registryRevision !== registry.revision() ||
      (entry.expiresAt !== null && now() >= entry.expiresAt)
    ) {
      probedForgeByHost.delete(host);
      return undefined;
    }
    return entry.forge;
  }

  function readFreshSshAlias(host: string): { forge: string | null; host: string } | undefined {
    const entry = probedForgeBySshAlias.get(host);
    if (!entry) {
      return undefined;
    }
    if (
      entry.registryRevision !== registry.revision() ||
      (entry.expiresAt !== null && now() >= entry.expiresAt)
    ) {
      probedForgeBySshAlias.delete(host);
      return undefined;
    }
    return { forge: entry.forge, host: entry.host };
  }

  function getService(forge: string): ForgeService | null {
    const normalized = forge.trim().toLowerCase();
    return normalized ? (adapter(normalized)?.service ?? null) : null;
  }

  function adapter(forge: string): { revision: number; service: ForgeService } | null {
    const adapterRevision =
      registry.adapterRevision(forge) ?? (options.createService ? registry.revision() : null);
    if (adapterRevision === null) {
      return null;
    }
    const cached = services.get(forge);
    if (cached?.revision === adapterRevision) return cached;

    const service = create(forge);
    if (!service) {
      services.delete(forge);
      return null;
    }
    const entry = { revision: adapterRevision, service };
    services.set(forge, entry);
    return entry;
  }

  function buildResolution(forge: string, host: string): ForgeResolution | null {
    const entry = adapter(forge);
    if (!entry) return null;
    return {
      forge,
      host,
      service: entry.service,
      adapterRevision: entry.revision,
      definition: registry.definitionOrNeutral(forge),
    };
  }

  async function probeHostForge(host: string): Promise<string | null> {
    const cached = readFreshProbe(host);
    if (cached !== undefined) {
      return cached;
    }
    const registryRevision = registry.revision();
    const existing = inFlightProbes.get(host);
    if (existing?.registryRevision === registryRevision) {
      return existing.promise;
    }
    const identity = Symbol(host);
    const pending = (async () => {
      try {
        // A caller-injected probe that throws degrades to "no forge" and is
        // cached negatively, so a transient failure is retried after the TTL.
        let probed: string | null;
        try {
          probed = await probeForge(host);
        } catch {
          probed = null;
        }
        if (registry.revision() !== registryRevision) {
          return null;
        }
        probedForgeByHost.set(host, {
          forge: probed,
          expiresAt: probed === null ? now() + NEGATIVE_PROBE_TTL_MS : null,
          registryRevision,
        });
        return probed;
      } finally {
        if (inFlightProbes.get(host)?.identity === identity) {
          inFlightProbes.delete(host);
        }
      }
    })();
    inFlightProbes.set(host, { registryRevision, identity, promise: pending });
    return pending;
  }

  function resolveFromRemoteUrl(remoteUrl: string | null): ForgeResolution | null {
    if (!remoteUrl) {
      return null;
    }
    const location = parseGitRemoteLocation(remoteUrl);
    if (!location) {
      return null;
    }
    const directMatch = classifyHost(location.host);
    if (directMatch.kind === "ambiguous") return null;
    if (directMatch.kind === "unique") {
      return buildResolution(directMatch.forge, location.host);
    }
    if (location.transport === "scp" || location.transport === "ssh") {
      const alias = readFreshSshAlias(location.host);
      if (alias?.forge) {
        return buildResolution(alias.forge, alias.host);
      }
    }
    const probed = readFreshProbe(location.host);
    if (!probed) {
      return null;
    }
    return buildResolution(probed, location.host);
  }

  async function resolveHost(host: string): Promise<ForgeResolution | null> {
    const normalized = normalizeHost(host);
    if (!normalized) {
      return null;
    }
    const match = classifyHost(normalized);
    if (match.kind === "unique") {
      return buildResolution(match.forge, normalized);
    }
    if (match.kind === "ambiguous") return null;
    const probed = await probeHostForge(normalized);
    if (!probed) {
      return null;
    }
    return buildResolution(probed, normalized);
  }

  async function resolveFromRemoteUrlAsync(
    remoteUrl: string | null,
  ): Promise<ForgeResolution | null> {
    if (!remoteUrl) {
      return null;
    }
    const location = parseGitRemoteLocation(remoteUrl);
    if (!location) {
      return null;
    }
    const directMatch = classifyHost(location.host);
    if (directMatch.kind === "unique") {
      return buildResolution(directMatch.forge, location.host);
    }
    if (directMatch.kind === "ambiguous") {
      return null;
    }

    const resolved = await resolveHostForProbe(location);
    if (resolved.match.kind === "unique") {
      rememberAliasForge(location.host, resolved.host, resolved.match.forge);
      return buildResolution(resolved.match.forge, resolved.host);
    }
    if (resolved.match.kind === "ambiguous") {
      return null;
    }

    const forge = await probeHostForge(resolved.host);
    rememberAliasForge(location.host, resolved.host, forge);
    if (!forge) {
      return null;
    }
    return buildResolution(forge, resolved.host);
  }

  // Seed the SSH-alias cache under the raw alias host with the resolved web
  // host so the synchronous resolveFromRemoteUrl preserves the real hostname.
  function rememberAliasForge(aliasHost: string, resolvedHost: string, forge: string | null): void {
    if (aliasHost === resolvedHost) {
      return;
    }
    probedForgeBySshAlias.set(aliasHost, {
      forge,
      host: resolvedHost,
      expiresAt: forge === null ? now() + NEGATIVE_PROBE_TTL_MS : null,
      registryRevision: registry.revision(),
    });
  }

  async function resolveHostForProbe(
    location: GitRemoteLocation,
  ): Promise<{ host: string; match: ForgeHostMatch }> {
    if (location.transport !== "scp" && location.transport !== "ssh") {
      return { host: location.host, match: { kind: "none" } };
    }

    const resolvedHost = await resolveSsh(location.host);
    if (!resolvedHost) {
      return { host: location.host, match: { kind: "none" } };
    }

    return { host: resolvedHost, match: classifyHost(resolvedHost) };
  }

  function invalidate(cwd: string): void {
    remoteUrlByCwd.delete(cwd);
    for (const { service } of services.values()) {
      service.invalidate({ cwd });
    }
  }

  return {
    resolveFromRemoteUrl,
    resolveFromRemoteUrlAsync,
    resolveHost,
    getService,
    invalidate,
    dispose() {
      unsubscribeRegistry();
      for (const { service } of services.values()) service.dispose?.();
      services.clear();
      probedForgeByHost.clear();
      remoteUrlByCwd.clear();
      inFlightProbes.clear();
    },
    async resolve(cwd: string): Promise<ForgeResolution | null> {
      return resolveFromRemoteUrlAsync(await resolveRemoteUrlCached(cwd));
    },
  };
}
