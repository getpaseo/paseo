import {
  getPreferredPluginContributionHost,
  pluginScreensHostKey,
} from "@/plugins/contribution-host";
import { actionScopeStore, type ActionScopeStore, type When } from "./action-scope-store";

const ACTION_ID_RE = /^[a-z][a-z0-9-]*\/[a-z0-9][a-z0-9._-]*$/i;

export class InvalidActionIdError extends Error {
  readonly actionId: string;

  constructor(actionId: string) {
    super(`Invalid namespaced action id "${actionId}": expected "<namespace>/<dot.name>"`);
    this.name = "InvalidActionIdError";
    this.actionId = actionId;
  }
}

export function isValidNamespacedActionId(actionId: string): boolean {
  return ACTION_ID_RE.test(actionId);
}

function assertValidActionId(actionId: string): void {
  if (!isValidNamespacedActionId(actionId)) {
    throw new InvalidActionIdError(actionId);
  }
}

export type ActionScopeKind = "global" | "workspace" | "agent";

export type ActionHandlerResult = boolean | undefined | void | { handled: boolean };

export interface ActionDispatchContext {
  payload?: unknown;
  hostId?: string | null;
  surfaceId?: string | null;
}

export type ActionHandler = (context: ActionDispatchContext) => ActionHandlerResult;

export type ActionRunner = (context: ActionDispatchContext) => ActionHandlerResult | Promise<void>;

export interface ActionErrorContext {
  readonly actionId: string;
  readonly hostId: string | null;
  readonly surfaceId: string | null;
}

export interface ActionDefinitionInput {
  id: string;
  title: string;
  icon?: string;
  scope?: ActionScopeKind;
  when?: When;
  hostId?: string | null;
  run?: ActionRunner;
}

export interface RegisteredActionDefinition {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
  readonly scope: ActionScopeKind;
  readonly when?: When;
  readonly hostId: string | null;
  readonly run?: ActionRunner;
}

export interface ActionHandlerOptions {
  enabled?: boolean | (() => boolean);
  priority?: number;
  hostId?: string | null;
  surfaceId?: string | null;
  overlayDepth?: number;
}

export interface ActionHostEnvironment {
  getActiveHostId(): string | null;
  getPreferredHostId?(actionId: string): string | null;
  getOnlineHostIds?(): readonly string[];
}

export interface ActionRegistryOptions {
  scopeStore?: ActionScopeStore;
  hosts?: ActionHostEnvironment;
  onError?: (error: unknown, context: ActionErrorContext) => void;
}

export interface ActionRegistry {
  registerAction(definition: ActionDefinitionInput): () => void;
  registerHandler(
    actionId: string,
    handler: ActionHandler,
    options?: ActionHandlerOptions,
  ): () => void;
  getAction(actionId: string): RegisteredActionDefinition | null;
  getActionDefinitions(actionId: string): readonly RegisteredActionDefinition[];
  listActions(): readonly RegisteredActionDefinition[];
  canDispatch(actionId: string, context?: ActionDispatchContext): boolean;
  dispatch(actionId: string, context?: ActionDispatchContext): boolean;
  subscribe(listener: () => void): () => void;
}

interface StoredActionDefinition extends RegisteredActionDefinition {
  readonly registeredAt: number;
}

interface StoredActionHandler {
  readonly actionId: string;
  readonly handler: ActionHandler;
  readonly enabled: boolean | (() => boolean);
  readonly priority: number;
  readonly hostId: string | null;
  readonly surfaceId: string | null;
  readonly overlayDepth: number;
  readonly registeredAt: number;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function"
  );
}

function defaultActionErrorHandler(error: unknown, context: ActionErrorContext): void {
  console.error(`[ActionRegistry] Action "${context.actionId}" failed:`, error);
}

function normalizeResultHandled(result: ActionHandlerResult): boolean {
  if (result === false) {
    return false;
  }
  if (
    typeof result === "object" &&
    result !== null &&
    "handled" in result &&
    result.handled === false
  ) {
    return false;
  }
  return true;
}

function isHandlerEnabled(entry: StoredActionHandler): boolean {
  return typeof entry.enabled === "function" ? entry.enabled() : entry.enabled;
}

function isHostOnline(hostId: string, onlineHostIds: readonly string[] | undefined): boolean {
  return onlineHostIds === undefined || onlineHostIds.includes(hostId);
}

function createDefaultHostEnvironment(scopeStore: ActionScopeStore): ActionHostEnvironment {
  return {
    getActiveHostId: () => scopeStore.getContext().hostId,
    getPreferredHostId: (actionId) => {
      const slashIndex = actionId.indexOf("/");
      const namespace = slashIndex === -1 ? actionId : actionId.slice(0, slashIndex);
      return (
        getPreferredPluginContributionHost(actionId) ??
        getPreferredPluginContributionHost(pluginScreensHostKey(namespace))
      );
    },
  };
}

function resolveGoverningDefinition(
  definitions: readonly StoredActionDefinition[],
  hostId: string | null,
): StoredActionDefinition | undefined {
  if (definitions.length === 0) return undefined;
  if (hostId !== null) {
    const exact = definitions.find((entry) => entry.hostId === hostId);
    if (exact) return exact;
  }
  return definitions.find((entry) => entry.hostId === null) ?? definitions[0];
}

function buildGlobalCandidateHosts(input: {
  activeHostId: string | null;
  preferredHostId: string | null;
  onlineHostIds: readonly string[] | undefined;
  definitions: readonly StoredActionDefinition[];
}): Array<string | null> {
  const candidates: Array<string | null> = [];
  const seen = new Set<string | null>();

  function pushHost(hostId: string | null): void {
    if (seen.has(hostId)) return;
    if (hostId !== null && !isHostOnline(hostId, input.onlineHostIds)) {
      return;
    }
    seen.add(hostId);
    candidates.push(hostId);
  }

  if (input.activeHostId !== null) {
    pushHost(input.activeHostId);
  }
  if (input.preferredHostId !== null) {
    pushHost(input.preferredHostId);
  }
  if (input.onlineHostIds !== undefined) {
    for (const hostId of input.onlineHostIds) {
      pushHost(hostId);
    }
  } else {
    for (const def of input.definitions) {
      if (def.hostId !== null) {
        pushHost(def.hostId);
      }
    }
  }
  pushHost(null);

  return candidates;
}

function buildActiveOnlyCandidateHosts(input: {
  activeHostId: string | null;
  onlineHostIds: readonly string[] | undefined;
}): Array<string | null> {
  const candidates: Array<string | null> = [];
  if (input.activeHostId !== null && isHostOnline(input.activeHostId, input.onlineHostIds)) {
    candidates.push(input.activeHostId);
  }
  candidates.push(null);
  return candidates;
}

/**
 * Runtime-mutable registry of namespaced actions and mounted React handler stacks.
 */
export function createActionRegistry(options: ActionRegistryOptions = {}): ActionRegistry {
  const scopeStore = options.scopeStore ?? actionScopeStore;
  const hosts = options.hosts ?? createDefaultHostEnvironment(scopeStore);
  const onError = options.onError ?? defaultActionErrorHandler;

  const definitionsByAction = new Map<string, StoredActionDefinition[]>();
  const handlersByAction = new Map<string, StoredActionHandler[]>();
  const listeners = new Set<() => void>();
  let nextRegistrationOrder = 1;

  function notify(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function resolveDispatchHosts(context: ActionDispatchContext | undefined) {
    const scopeContext = scopeStore.getContext();
    const activeHostId = context?.hostId !== undefined ? context.hostId : hosts.getActiveHostId();
    const activeSurfaceId =
      context?.surfaceId !== undefined ? context.surfaceId : scopeContext.surfaceId;
    const onlineHostIds = hosts.getOnlineHostIds?.();
    return { activeHostId, activeSurfaceId, onlineHostIds };
  }

  function getEligibleHandlers(
    actionId: string,
    activeHostId: string | null,
    activeSurfaceId: string | null,
    onlineHostIds: readonly string[] | undefined,
  ): StoredActionHandler[] {
    const registeredHandlers = handlersByAction.get(actionId);
    if (!registeredHandlers || registeredHandlers.length === 0) {
      return [];
    }
    const definitions = definitionsByAction.get(actionId) ?? [];
    const eligible = registeredHandlers.filter((entry) => {
      if (!isHandlerEnabled(entry)) {
        return false;
      }
      if (entry.hostId !== null) {
        if (activeHostId === null || entry.hostId !== activeHostId) {
          return false;
        }
        if (!isHostOnline(entry.hostId, onlineHostIds)) {
          return false;
        }
      }
      if (
        entry.surfaceId !== null &&
        activeSurfaceId !== null &&
        entry.surfaceId !== activeSurfaceId
      ) {
        return false;
      }
      const governing = resolveGoverningDefinition(definitions, entry.hostId ?? activeHostId);
      if (governing && !scopeStore.evaluate(governing.when)) {
        return false;
      }
      return true;
    });

    eligible.sort((left, right) => {
      if (left.overlayDepth !== right.overlayDepth) {
        return right.overlayDepth - left.overlayDepth;
      }
      if (left.priority !== right.priority) {
        return right.priority - left.priority;
      }
      const leftSurfaceMatch =
        activeSurfaceId !== null && left.surfaceId === activeSurfaceId ? 1 : 0;
      const rightSurfaceMatch =
        activeSurfaceId !== null && right.surfaceId === activeSurfaceId ? 1 : 0;
      if (leftSurfaceMatch !== rightSurfaceMatch) {
        return rightSurfaceMatch - leftSurfaceMatch;
      }
      return right.registeredAt - left.registeredAt;
    });

    return eligible;
  }

  function getCandidateRunnableDefinitions(
    actionId: string,
    activeHostId: string | null,
    onlineHostIds: readonly string[] | undefined,
  ): StoredActionDefinition[] {
    const definitions = definitionsByAction.get(actionId);
    if (!definitions || definitions.length === 0) {
      return [];
    }
    const runnable = definitions.filter(
      (def) => typeof def.run === "function" && scopeStore.evaluate(def.when),
    );
    if (runnable.length === 0) {
      return [];
    }

    // Any runnable global definition enables D523 global fallback; the loop
    // below keeps workspace/agent definitions active-host-only via their own scope.
    const hasGlobalRunnable = runnable.some((def) => def.scope === "global");
    const candidateHosts = hasGlobalRunnable
      ? buildGlobalCandidateHosts({
          activeHostId,
          preferredHostId: hosts.getPreferredHostId?.(actionId) ?? null,
          onlineHostIds,
          definitions: runnable,
        })
      : buildActiveOnlyCandidateHosts({ activeHostId, onlineHostIds });

    const ordered: StoredActionDefinition[] = [];
    for (const candidateHostId of candidateHosts) {
      for (const def of runnable) {
        if (def.hostId !== candidateHostId) {
          continue;
        }
        // Check each candidate's own scope so a non-global registration on
        // another host never executes via a global registration on another host.
        if (def.scope !== "global" && def.hostId !== null && def.hostId !== activeHostId) {
          continue;
        }
        ordered.push(def);
      }
    }
    return ordered;
  }

  return {
    registerAction(definition: ActionDefinitionInput): () => void {
      assertValidActionId(definition.id);
      const hostId = definition.hostId ?? null;
      const entry: StoredActionDefinition = {
        id: definition.id,
        title: definition.title,
        ...(definition.icon !== undefined ? { icon: definition.icon } : {}),
        scope: definition.scope ?? "global",
        ...(definition.when !== undefined ? { when: definition.when } : {}),
        hostId,
        ...(definition.run !== undefined ? { run: definition.run } : {}),
        registeredAt: nextRegistrationOrder++,
      };

      const existing = definitionsByAction.get(definition.id) ?? [];
      const next = existing.filter((candidate) => candidate.hostId !== hostId);
      next.push(entry);
      definitionsByAction.set(definition.id, next);
      notify();

      return () => {
        const current = definitionsByAction.get(definition.id);
        if (!current || !current.includes(entry)) {
          return;
        }
        const remaining = current.filter((candidate) => candidate !== entry);
        if (remaining.length === 0) {
          definitionsByAction.delete(definition.id);
        } else {
          definitionsByAction.set(definition.id, remaining);
        }
        notify();
      };
    },

    registerHandler(
      actionId: string,
      handler: ActionHandler,
      handlerOptions: ActionHandlerOptions = {},
    ): () => void {
      assertValidActionId(actionId);
      const entry: StoredActionHandler = {
        actionId,
        handler,
        enabled: handlerOptions.enabled ?? true,
        priority: handlerOptions.priority ?? 0,
        hostId: handlerOptions.hostId ?? null,
        surfaceId: handlerOptions.surfaceId ?? null,
        overlayDepth: handlerOptions.overlayDepth ?? 0,
        registeredAt: nextRegistrationOrder++,
      };

      const existing = handlersByAction.get(actionId) ?? [];
      handlersByAction.set(actionId, [...existing, entry]);
      notify();

      return () => {
        const current = handlersByAction.get(actionId);
        if (!current || !current.includes(entry)) {
          return;
        }
        const remaining = current.filter((candidate) => candidate !== entry);
        if (remaining.length === 0) {
          handlersByAction.delete(actionId);
        } else {
          handlersByAction.set(actionId, remaining);
        }
        notify();
      };
    },

    getAction(actionId: string): RegisteredActionDefinition | null {
      const definitions = definitionsByAction.get(actionId);
      if (!definitions || definitions.length === 0) {
        return null;
      }
      return resolveGoverningDefinition(definitions, hosts.getActiveHostId()) ?? null;
    },

    getActionDefinitions(actionId: string): readonly RegisteredActionDefinition[] {
      return definitionsByAction.get(actionId) ?? [];
    },

    listActions(): readonly RegisteredActionDefinition[] {
      const activeHostId = hosts.getActiveHostId();
      const result: RegisteredActionDefinition[] = [];
      for (const definitions of definitionsByAction.values()) {
        const chosen = resolveGoverningDefinition(definitions, activeHostId);
        if (chosen) {
          result.push(chosen);
        }
      }
      return result;
    },

    canDispatch(actionId: string, context?: ActionDispatchContext): boolean {
      const { activeHostId, activeSurfaceId, onlineHostIds } = resolveDispatchHosts(context);
      if (getEligibleHandlers(actionId, activeHostId, activeSurfaceId, onlineHostIds).length > 0) {
        return true;
      }
      return getCandidateRunnableDefinitions(actionId, activeHostId, onlineHostIds).length > 0;
    },

    dispatch(actionId: string, context?: ActionDispatchContext): boolean {
      const { activeHostId, activeSurfaceId, onlineHostIds } = resolveDispatchHosts(context);
      const handlers = getEligibleHandlers(actionId, activeHostId, activeSurfaceId, onlineHostIds);
      for (const entry of handlers) {
        const outcome = entry.handler({
          payload: context?.payload,
          hostId: activeHostId,
          surfaceId: activeSurfaceId,
        });
        if (normalizeResultHandled(outcome)) {
          return true;
        }
      }

      const definitions = getCandidateRunnableDefinitions(actionId, activeHostId, onlineHostIds);
      for (const def of definitions) {
        if (!def.run) continue;
        const resolvedHostId = def.hostId ?? activeHostId;
        const outcome = def.run({
          payload: context?.payload,
          hostId: resolvedHostId,
          surfaceId: activeSurfaceId,
        });
        if (isPromiseLike(outcome)) {
          void Promise.resolve(outcome).catch((error: unknown) => {
            onError(error, {
              actionId,
              hostId: resolvedHostId,
              surfaceId: activeSurfaceId,
            });
          });
          return true;
        }
        if (normalizeResultHandled(outcome)) {
          return true;
        }
      }

      return false;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const actionRegistry = createActionRegistry();
