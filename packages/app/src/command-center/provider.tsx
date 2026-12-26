import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useActionRegistry } from "@/actions";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import type { CommandCenterContribution } from "./contributions";
import { createCommandCenterRegistry, type CommandCenterRegistry } from "./registry";

/** The action scope the open Command Center covers the app with. */
export const COMMAND_CENTER_SCOPE = "paseo/command-center";

const CommandCenterRegistryContext = createContext<CommandCenterRegistry | null>(null);

export function CommandCenterProvider({ children }: { children: ReactNode }) {
  const registryRef = useRef<CommandCenterRegistry | null>(null);
  if (!registryRef.current) registryRef.current = createCommandCenterRegistry();

  return (
    <CommandCenterRegistryContext.Provider value={registryRef.current}>
      {children}
    </CommandCenterRegistryContext.Provider>
  );
}

function useCommandCenterRegistry(): CommandCenterRegistry {
  const registry = useContext(CommandCenterRegistryContext);
  if (!registry) throw new Error("CommandCenterProvider is required");
  return registry;
}

export function useCommandCenterContributions() {
  const registry = useCommandCenterRegistry();
  return useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot);
}

export function useCommandCenterActions(input: {
  sourceId: string;
  enabled: boolean;
  actions: readonly CommandCenterContribution[];
}): void {
  const registry = useCommandCenterRegistry();
  const ownerRef = useRef({ sourceId: input.sourceId, token: Symbol(input.sourceId) });
  if (ownerRef.current.sourceId !== input.sourceId) {
    ownerRef.current = { sourceId: input.sourceId, token: Symbol(input.sourceId) };
  }
  const owner = ownerRef.current;

  useEffect(() => {
    return () => registry.remove(owner);
  }, [owner, registry]);

  useEffect(() => {
    if (!input.enabled) {
      registry.remove(owner);
      return;
    }
    registry.replace({ owner, contributions: input.actions });
  }, [input.actions, input.enabled, owner, registry]);
}

export interface CommandCenterActionRunner {
  /** Whether the open Command Center lists `actionId`: the screen beneath it can run it. */
  canDispatch(actionId: string): boolean;
  /** Runs `actionId` for the screen beneath the Command Center, as its keys would there. */
  dispatch(actionId: string): void;
}

/**
 * Runs registry actions from Command Center rows. The open Command Center covers the screen
 * beneath it, so a row asks the registry as if it were closed; a handler mounted on that screen
 * takes the action ahead of the action's `run`, as it does for the action's keys. A new runner
 * comes with each opening, so rows answer for the screen the user opened the Command Center on.
 */
export function useCommandCenterActionRunner(): CommandCenterActionRunner {
  const actions = useActionRegistry();
  const open = useKeyboardShortcutsStore((state) => state.commandCenterOpen);
  return useMemo(() => {
    const beneath = { beneath: COMMAND_CENTER_SCOPE };
    return {
      canDispatch: (actionId) => open && actions.canDispatch(actionId, beneath),
      dispatch: (actionId) => {
        actions.dispatch(actionId, beneath);
      },
    };
  }, [actions, open]);
}
