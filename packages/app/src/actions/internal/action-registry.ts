import type {
  ActionScopeStore,
  ScopeActivation,
  ScopeVisibilityOptions,
} from "./action-scope-store";

const ACTION_ID_RE = /^[a-z][a-z0-9-]*\/[a-z0-9][a-z0-9._-]*$/i;

export class InvalidActionIdError extends Error {
  readonly actionId: string;

  constructor(actionId: string) {
    super(`Invalid action id "${actionId}": expected "<namespace>/<dot.name>"`);
    this.name = "InvalidActionIdError";
    this.actionId = actionId;
  }
}

export class DuplicateActionError extends Error {
  readonly actionId: string;
  readonly owner: string | null;

  constructor(actionId: string, owner: string | null) {
    super(`Action "${actionId}" is already registered by owner ${owner ?? "(none)"}`);
    this.name = "DuplicateActionError";
    this.actionId = actionId;
    this.owner = owner;
  }
}

function assertValidActionId(actionId: string): void {
  if (!ACTION_ID_RE.test(actionId)) {
    throw new InvalidActionIdError(actionId);
  }
}

/** Where an action runs. Same vocabulary as `addCommandCenterItem`'s `context`. */
export type ActionContext = "global" | "workspace" | "agent";

export interface ActionInvocation {
  readonly actionId: string;
  /** The owner whose `run` this is; `null` for a mounted handler or an unowned action. */
  readonly owner: string | null;
  /** A position the caller picked, such as the third item. */
  readonly index?: number;
  /**
   * The `KeyboardEvent.key` of the press that fired the binding. A menu, button or Command Center
   * dispatch has none, so an action that treats one of its keys specially can tell them apart.
   */
  readonly key?: string;
  /** The modifier keys held for that press, as `shift`, `ctrl`, `alt` and `meta`; none is left out. */
  readonly modifiers?: readonly string[];
}

/** Return this, synchronously, to pass the action on to the next handler or `run`. */
export interface ActionDeclined {
  readonly handled: false;
}

/**
 * Returning nothing means handled. A returned promise also counts as handled;
 * its rejection goes to `onError` and is never re-dispatched.
 */
export type ActionHandler = (invocation: ActionInvocation) => void | ActionDeclined | Promise<void>;

export interface ActionDefinitionInput {
  id: string;
  title: string;
  icon?: string;
  /** Defaults to `"global"`. */
  context?: ActionContext;
  /** Opaque registrant. Core registers with none (`null`). */
  owner?: string | null;
  run?: ActionHandler;
}

export interface RegisteredAction {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
  readonly context: ActionContext;
  /** Every owner that registered this id, earliest first. */
  readonly owners: readonly (string | null)[];
}

export interface ActionHandlerOptions {
  /**
   * The activation of the surface this handler is mounted in. The handler runs
   * only while that activation is active, and the innermost one wins.
   */
  scope?: ScopeActivation;
  /** Read on every dispatch. A disabled handler is invisible to `canDispatch`. */
  enabled?: () => boolean;
}

/**
 * Picks which owners' `run` to try, in order, for one dispatch. The app
 * supplies it; the registry never learns what an owner is.
 */
export type OrderOwners = (action: RegisteredAction) => readonly (string | null)[];

export interface ActionErrorInfo {
  readonly actionId: string;
  readonly owner: string | null;
}

export interface ActionRegistryOptions {
  scopes: ActionScopeStore;
  /** Defaults to every owner, earliest registration first. */
  orderOwners?: OrderOwners;
  onError?: (error: unknown, info: ActionErrorInfo) => void;
}

export interface ActionDispatchInput extends ScopeVisibilityOptions {
  index?: number;
  key?: string;
  modifiers?: readonly string[];
}

export interface ActionRegistry {
  registerAction(definition: ActionDefinitionInput): () => void;
  registerHandler(
    actionId: string,
    handler: ActionHandler,
    options?: ActionHandlerOptions,
  ): () => void;
  getAction(actionId: string): RegisteredAction | null;
  listActions(): readonly RegisteredAction[];
  /** Whether a dispatch now would reach an enabled handler or a `run`. */
  canDispatch(actionId: string, options?: ScopeVisibilityOptions): boolean;
  /**
   * Tries mounted handlers, innermost active scope first, then each owner's
   * `run` in the injected order. Returns whether one took the action.
   */
  dispatch(actionId: string, input?: ActionDispatchInput): boolean;
  subscribe(listener: () => void): () => void;
}

interface StoredDefinition {
  readonly owner: string | null;
  readonly title: string;
  readonly icon?: string;
  readonly context: ActionContext;
  readonly run?: ActionHandler;
}

interface StoredHandler {
  readonly handler: ActionHandler;
  readonly scope: ScopeActivation | null;
  readonly enabled: () => boolean;
}

function everyOwner(action: RegisteredAction): readonly (string | null)[] {
  return action.owners;
}

function defaultOnError(error: unknown, info: ActionErrorInfo): void {
  console.error(`[actions] "${info.actionId}" failed:`, error);
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function"
  );
}

function isDeclined(value: unknown): value is ActionDeclined {
  return typeof value === "object" && value !== null && "handled" in value && !value.handled;
}

function alwaysEnabled(): boolean {
  return true;
}

function addToList<T>(map: Map<string, T[]>, key: string, value: T): void {
  map.set(key, [...(map.get(key) ?? []), value]);
}

function removeFromList<T>(map: Map<string, T[]>, key: string, value: T): boolean {
  const current = map.get(key);
  if (!current?.includes(value)) {
    return false;
  }
  const remaining = current.filter((entry) => entry !== value);
  if (remaining.length === 0) {
    map.delete(key);
  } else {
    map.set(key, remaining);
  }
  return true;
}

/** The earliest registration describes the action; later owners add their `run`. */
function toRegisteredAction(
  id: string,
  definitions: readonly StoredDefinition[],
): RegisteredAction {
  const [first] = definitions;
  return {
    id,
    title: first.title,
    ...(first.icon !== undefined ? { icon: first.icon } : {}),
    context: first.context,
    owners: definitions.map((entry) => entry.owner),
  };
}

/**
 * Namespaced actions, the `run` each owner registers for them, and the
 * handlers mounted surfaces attach. The same id from two owners is one action.
 */
export function createActionRegistry(options: ActionRegistryOptions): ActionRegistry {
  const { scopes } = options;
  const orderOwners = options.orderOwners ?? everyOwner;
  const onError = options.onError ?? defaultOnError;
  const definitionsById = new Map<string, StoredDefinition[]>();
  const handlersById = new Map<string, StoredHandler[]>();
  const listeners = new Set<() => void>();

  function notify(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  /**
   * Enabled handlers whose scope activation is active: innermost first,
   * unscoped last, earliest registration first among equals.
   */
  function eligibleHandlers(
    actionId: string,
    visibility: ScopeVisibilityOptions | undefined,
  ): StoredHandler[] {
    const ranked: Array<{ entry: StoredHandler; rank: number }> = [];
    for (const entry of handlersById.get(actionId) ?? []) {
      const rank = scopes.depthOf(entry.scope, visibility);
      if (rank === null) continue;
      if (!entry.enabled()) continue;
      ranked.push({ entry, rank });
    }
    // Array#sort is stable, so equal ranks keep registration order.
    ranked.sort((left, right) => right.rank - left.rank);
    return ranked.map(({ entry }) => entry);
  }

  function eligibleRunners(actionId: string): StoredDefinition[] {
    const definitions = definitionsById.get(actionId);
    if (!definitions) {
      return [];
    }
    const runners: StoredDefinition[] = [];
    for (const owner of orderOwners(toRegisteredAction(actionId, definitions))) {
      const entry = definitions.find((candidate) => candidate.owner === owner);
      if (entry?.run) runners.push(entry);
    }
    return runners;
  }

  /** Runs one handler and reports whether it took the action. */
  function invoke(handler: ActionHandler, invocation: ActionInvocation): boolean {
    const info = { actionId: invocation.actionId, owner: invocation.owner };
    let outcome: ReturnType<ActionHandler>;
    try {
      outcome = handler(invocation);
    } catch (error) {
      onError(error, info);
      return true;
    }
    if (isPromiseLike(outcome)) {
      outcome.then(undefined, (error: unknown) => onError(error, info));
      return true;
    }
    return !isDeclined(outcome);
  }

  function invocationFor(
    actionId: string,
    owner: string | null,
    input: ActionDispatchInput | undefined,
  ): ActionInvocation {
    return {
      actionId,
      owner,
      ...(input?.index !== undefined ? { index: input.index } : {}),
      ...(input?.key !== undefined ? { key: input.key } : {}),
      ...(input?.modifiers?.length ? { modifiers: input.modifiers } : {}),
    };
  }

  return {
    registerAction(definition) {
      assertValidActionId(definition.id);
      const owner = definition.owner ?? null;
      if (definitionsById.get(definition.id)?.some((entry) => entry.owner === owner)) {
        throw new DuplicateActionError(definition.id, owner);
      }
      const entry: StoredDefinition = {
        owner,
        title: definition.title,
        ...(definition.icon !== undefined ? { icon: definition.icon } : {}),
        context: definition.context ?? "global",
        ...(definition.run !== undefined ? { run: definition.run } : {}),
      };
      addToList(definitionsById, definition.id, entry);
      notify();
      return () => {
        if (removeFromList(definitionsById, definition.id, entry)) {
          notify();
        }
      };
    },

    registerHandler(actionId, handler, handlerOptions = {}) {
      assertValidActionId(actionId);
      const entry: StoredHandler = {
        handler,
        scope: handlerOptions.scope ?? null,
        enabled: handlerOptions.enabled ?? alwaysEnabled,
      };
      addToList(handlersById, actionId, entry);
      notify();
      return () => {
        if (removeFromList(handlersById, actionId, entry)) {
          notify();
        }
      };
    },

    getAction(actionId) {
      const definitions = definitionsById.get(actionId);
      return definitions ? toRegisteredAction(actionId, definitions) : null;
    },

    listActions() {
      return [...definitionsById].map(([id, definitions]) => toRegisteredAction(id, definitions));
    },

    canDispatch(actionId, visibility) {
      return (
        eligibleHandlers(actionId, visibility).length > 0 || eligibleRunners(actionId).length > 0
      );
    },

    dispatch(actionId, input) {
      for (const entry of eligibleHandlers(actionId, input)) {
        if (invoke(entry.handler, invocationFor(actionId, null, input))) {
          return true;
        }
      }
      for (const entry of eligibleRunners(actionId)) {
        if (entry.run && invoke(entry.run, invocationFor(actionId, entry.owner, input))) {
          return true;
        }
      }
      return false;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
