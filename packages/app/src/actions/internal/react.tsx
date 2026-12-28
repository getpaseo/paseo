import {
  createContext,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { ActionHandler, ActionRegistry } from "./action-registry";
import type { ActionScopeStore, ScopeActivation } from "./action-scope-store";

interface ActionRegistries {
  actions: ActionRegistry;
  scopes: ActionScopeStore;
}

const ActionRegistriesContext = createContext<ActionRegistries | null>(null);

/**
 * The activation the surrounding surface handlers belong to. `undefined` means
 * no surface encloses them; `null` means the enclosing surface is inactive, so
 * its handlers stay unregistered rather than running unscoped.
 */
const EnclosingScopeContext = createContext<ScopeActivation | null | undefined>(undefined);

export function ActionRegistryProvider({
  actions,
  scopes,
  children,
}: ActionRegistries & { children: ReactNode }) {
  const [value] = useState<ActionRegistries>(() => ({ actions, scopes }));
  return (
    <ActionRegistriesContext.Provider value={value}>{children}</ActionRegistriesContext.Provider>
  );
}

function useActionRegistries(): ActionRegistries {
  const registries = useContext(ActionRegistriesContext);
  if (!registries) {
    throw new Error("Action hooks must be used within ActionRegistryProvider");
  }
  return registries;
}

export function useActionRegistry(): ActionRegistry {
  return useActionRegistries().actions;
}

export function useActionScopeStore(): ActionScopeStore {
  return useActionRegistries().scopes;
}

export interface UseActionScopeOptions {
  active: boolean;
  /**
   * For an overlay, such as a dialog, menu or the Command Center: while open,
   * it hides every scope not mounted inside it and every handler mounted in no
   * scope. Wrap its content in `ActionScope` so the scopes inside stay active.
   */
  covers?: boolean;
}

/**
 * Activates `name` while `active` holds, as the innermost scope, inside the
 * enclosing `ActionScope`. Returns the activation, or `null` while inactive.
 * A scope inside an inactive surface stays inactive; an overlay opens anyway.
 * Pass the activation to `ActionScope` or to `useActionHandler`'s `scope`.
 */
export function useActionScope(
  name: string,
  options: UseActionScopeOptions,
): ScopeActivation | null {
  const { scopes } = useActionRegistries();
  const enclosingScope = useContext(EnclosingScopeContext);
  const [activation, setActivation] = useState<ScopeActivation | null>(null);
  const covers = options.covers ?? false;
  const parent = enclosingScope ?? null;
  const active = options.active && (covers || enclosingScope !== null);
  // Layout effects, here and in `useActionHandler`: a scope the screen shows as active takes keys
  // before the screen paints, so a key pressed right after a click reaches it.
  useLayoutEffect(() => {
    if (!active) return;
    const next = scopes.activate(name, { parent, covers });
    setActivation(next);
    return () => {
      next.release();
      setActivation((current) => (current === next ? null : current));
    };
  }, [scopes, name, active, parent, covers]);
  return active ? activation : null;
}

/** Puts every `useActionHandler` below it in `activation`. */
export function ActionScope({
  activation,
  children,
}: {
  activation: ScopeActivation | null;
  children: ReactNode;
}) {
  return (
    <EnclosingScopeContext.Provider value={activation}>{children}</EnclosingScopeContext.Provider>
  );
}

/**
 * The content of an open overlay that registers no keys, such as the mobile
 * menu sheet. While mounted it hides every scope not mounted inside it and
 * every handler mounted in no scope, so a key the surface beneath binds does
 * nothing until the overlay closes. An overlay that registers keys gets its
 * cover from `useOverlayRegistration` instead.
 */
export function ActionCover({ name, children }: { name: string; children: ReactNode }) {
  const activation = useActionScope(name, { active: true, covers: true });
  return <ActionScope activation={activation}>{children}</ActionScope>;
}

export interface UseActionHandlerOptions {
  /**
   * Read on every dispatch. `false` leaves the action to the next handler, and
   * hides this one from badges, Command Center and iOS claims.
   */
  enabled?: boolean | (() => boolean);
  /** Overrides the enclosing `ActionScope`. `null` keeps the handler unregistered. */
  scope?: ScopeActivation | null;
}

/**
 * Attaches `handler` to each of `actionIds` for as long as the component is
 * mounted. It registers once per scope activation and reads the latest
 * `handler` and `enabled` on each dispatch, so re-renders never reorder it.
 */
export function useActionHandler(
  actionIds: string | readonly string[],
  handler: ActionHandler,
  options: UseActionHandlerOptions = {},
): void {
  const actions = useActionRegistry();
  const enclosingScope = useContext(EnclosingScopeContext);
  const scope = options.scope !== undefined ? options.scope : enclosingScope;
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const enabledRef = useRef(options.enabled);
  enabledRef.current = options.enabled;
  const idsKey = typeof actionIds === "string" ? actionIds : actionIds.join(" ");

  useLayoutEffect(() => {
    if (scope === null || idsKey === "") return;
    const isEnabled = () => {
      const enabled = enabledRef.current;
      if (enabled === undefined) return true;
      return typeof enabled === "function" ? enabled() : enabled;
    };
    const disposers = idsKey.split(" ").map((actionId) =>
      actions.registerHandler(actionId, (invocation) => handlerRef.current(invocation), {
        ...(scope ? { scope } : {}),
        enabled: isEnabled,
      }),
    );
    return () => {
      for (const dispose of disposers) dispose();
    };
  }, [actions, scope, idsKey]);
}
