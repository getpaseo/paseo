import { useCallback, useSyncExternalStore } from "react";
import { renderForgeLineAnchor } from "@getpaseo/plugin";
import type {
  PluginForgeClientProviderContribution,
  PluginForgeClientView,
} from "@getpaseo/plugin";
import {
  DEV_FORGE_DEFINITIONS,
  FORGE_DEFINITIONS,
  type ForgeDefinition,
} from "@getpaseo/protocol/forge-manifest";
import { z } from "zod";
import type {
  ClientForgeFactsEntry,
  ClientForgeLogicModule,
  ForgeSpecificEnvelope,
  ForgeUrlGrammar,
  MergeCapability,
} from "@/git/client-forge-module";
import { CLIENT_FORGE_LOGIC_MODULES } from "@/git/forges";

export interface InstalledClientForgeProvider {
  pluginId: string;
  contribution: PluginForgeClientProviderContribution;
}

export interface ClientForgeHostSnapshot {
  readonly definitionsById: ReadonlyMap<string, ForgeDefinition>;
  readonly logicById: ReadonlyMap<string, ClientForgeLogicModule>;
  readonly factsByFamily: ReadonlyMap<string, ClientForgeFactsEntry<ForgeSpecificEnvelope>>;
  readonly pluginViewsById: ReadonlyMap<string, PluginForgeClientView>;
}

export interface ClientForgeRegistryConflict {
  pluginId: string;
  providerId: string;
  message: string;
}

const BUILTIN_DEFINITIONS = [...FORGE_DEFINITIONS, ...DEV_FORGE_DEFINITIONS];
const BUILTIN_IDS = new Set(BUILTIN_DEFINITIONS.map((d) => d.id));
const MergeMethodSchema = z.enum(["merge", "squash", "rebase"]);
const MergeCapabilitySchema = z.object({
  directMergeReady: z.boolean(),
  canEnableAutoMerge: z.boolean(),
  autoMergeEnabled: z.boolean(),
  canDisableAutoMerge: z.boolean(),
  mergeBlockedByQueue: z.boolean(),
  allowedMethods: z.array(MergeMethodSchema),
  preferredMethod: MergeMethodSchema.nullable(),
});

export const BUILTIN_CLIENT_FORGE_HOST: ClientForgeHostSnapshot = {
  definitionsById: new Map(BUILTIN_DEFINITIONS.map((d) => [d.id, d])),
  logicById: new Map(CLIENT_FORGE_LOGIC_MODULES.map((m) => [m.id, m])),
  factsByFamily: new Map(
    CLIENT_FORGE_LOGIC_MODULES.flatMap((m) =>
      m.facts ? [[m.facts.family, m.facts] as const] : [],
    ),
  ),
  pluginViewsById: new Map(),
};

function toUrlGrammar(
  grammar: PluginForgeClientProviderContribution["urlGrammar"],
): ForgeUrlGrammar | undefined {
  if (!grammar) return undefined;
  return {
    treeInfix: grammar.treeInfix,
    blobInfix: grammar.blobInfix,
    lineAnchor: (start, end) => renderForgeLineAnchor(grammar.lineAnchor, start, end),
    changeRequestChecksSuffix: grammar.changeRequestChecksSuffix,
    referencePaths: grammar.referencePaths?.map(({ kind, infix, sigil }) => ({
      kind,
      infix,
      sigil,
    })),
  };
}

function createFactsEntry(
  facts: PluginForgeClientProviderContribution["facts"],
): ClientForgeFactsEntry<ForgeSpecificEnvelope> | undefined {
  if (!facts) return undefined;
  const parse = (value: unknown): ForgeSpecificEnvelope | null => {
    try {
      const result = facts.schema.safeParse(value);
      return result.success ? (result.data as ForgeSpecificEnvelope) : null;
    } catch (error) {
      console.warn(`[Plugins] Forge facts parser failed for ${facts.family}`, error);
      return null;
    }
  };
  return {
    family: facts.family,
    parse,
    deriveMergeCapability(value: unknown) {
      const parsed = parse(value);
      if (!parsed || !facts.deriveMergeCapability) return null;
      try {
        const cap = MergeCapabilitySchema.safeParse(facts.deriveMergeCapability(parsed));
        return cap.success ? { ...cap.data, allowedMethods: [...cap.data.allowedMethods] } : null;
      } catch (error) {
        console.warn(`[Plugins] Forge merge capability failed for ${facts.family}`, error);
        return null;
      }
    },
    nativeFallbackChecks: [],
  };
}

function createHostSnapshot(providers: readonly InstalledClientForgeProvider[]) {
  const definitionsById = new Map(BUILTIN_CLIENT_FORGE_HOST.definitionsById);
  const logicById = new Map(BUILTIN_CLIENT_FORGE_HOST.logicById);
  const factsByFamily = new Map(BUILTIN_CLIENT_FORGE_HOST.factsByFamily);
  const pluginViewsById = new Map<string, PluginForgeClientView>();
  const conflicts: ClientForgeRegistryConflict[] = [];

  for (const { pluginId, contribution } of providers) {
    const providerId = contribution.definition.id;
    if (definitionsById.has(providerId)) {
      conflicts.push({
        pluginId,
        providerId,
        message: BUILTIN_IDS.has(providerId)
          ? `Forge provider ${providerId} conflicts with a built-in provider`
          : `Forge provider ${providerId} is already registered on this host`,
      });
      continue;
    }
    const facts = createFactsEntry(contribution.facts);
    if (facts && factsByFamily.has(facts.family)) {
      conflicts.push({
        pluginId,
        providerId,
        message: `Forge facts family ${facts.family} is already registered on this host`,
      });
      continue;
    }
    const def = contribution.definition;
    definitionsById.set(providerId, {
      ...def,
      cloudHosts: def.cloudHosts ? [...def.cloudHosts] : undefined,
      iconKind: def.id,
      ...(contribution.setup ? { setup: { pluginId, screenId: contribution.setup.screenId } } : {}),
    });
    logicById.set(providerId, {
      id: providerId,
      urlGrammar: toUrlGrammar(contribution.urlGrammar),
      facts,
    });
    if (facts) factsByFamily.set(facts.family, facts);
    if (contribution.view) pluginViewsById.set(providerId, contribution.view);
  }
  return { snapshot: { definitionsById, logicById, factsByFamily, pluginViewsById }, conflicts };
}

export class ClientForgeRegistry {
  private readonly byHost = new Map<string, ClientForgeHostSnapshot>();
  private readonly listenersByHost = new Map<string, Set<() => void>>();

  getHostSnapshot = (serverId: string): ClientForgeHostSnapshot =>
    this.byHost.get(serverId) ?? BUILTIN_CLIENT_FORGE_HOST;

  subscribeHost(serverId: string, listener: () => void): () => void {
    const listeners = this.listenersByHost.get(serverId) ?? new Set<() => void>();
    listeners.add(listener);
    this.listenersByHost.set(serverId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listenersByHost.delete(serverId);
    };
  }

  replaceHost(
    serverId: string,
    providers: readonly InstalledClientForgeProvider[],
  ): ClientForgeRegistryConflict[] {
    const { snapshot, conflicts } = createHostSnapshot(providers);
    if (providers.length === 0) this.byHost.delete(serverId);
    else this.byHost.set(serverId, snapshot);
    this.publish(serverId);
    return conflicts;
  }

  removeHost(serverId: string): void {
    if (this.byHost.delete(serverId)) this.publish(serverId);
  }

  private publish(serverId: string): void {
    for (const listener of this.listenersByHost.get(serverId) ?? []) listener();
  }
}

export const clientForgeRegistry = new ClientForgeRegistry();

export function useClientForgeHost(serverId: string): ClientForgeHostSnapshot {
  const subscribe = useCallback(
    (listener: () => void) => clientForgeRegistry.subscribeHost(serverId, listener),
    [serverId],
  );
  const getSnapshot = useCallback(() => clientForgeRegistry.getHostSnapshot(serverId), [serverId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export const getClientForgeDefinition = (
  host: ClientForgeHostSnapshot,
  id: string,
): ForgeDefinition | null => host.definitionsById.get(id) ?? null;

export const getClientForgeLogic = (
  host: ClientForgeHostSnapshot,
  id: string,
): ClientForgeLogicModule | null => host.logicById.get(id) ?? null;

function factsEntryFor(
  host: ClientForgeHostSnapshot,
  value: unknown,
): ClientForgeFactsEntry<ForgeSpecificEnvelope> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const family = Reflect.get(value, "forge");
  return typeof family === "string" ? host.factsByFamily.get(family) : undefined;
}

export const parseHostForgeFacts = (
  host: ClientForgeHostSnapshot,
  value: unknown,
): ForgeSpecificEnvelope | null => factsEntryFor(host, value)?.parse(value) ?? null;

export const deriveHostMergeCapability = (
  host: ClientForgeHostSnapshot,
  value: unknown,
): MergeCapability | null => factsEntryFor(host, value)?.deriveMergeCapability(value) ?? null;
