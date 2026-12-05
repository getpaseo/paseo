import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
} from "react";
import {
  ActionRegistryProvider,
  createActionRegistry,
  createActionScopeStore,
  type ActionHandler,
  type ActionRegistry,
  type ActionScopeStore,
} from "@/actions";
import {
  createKeybindingRegistry,
  KeybindingRegistryProvider,
  type KeybindingRegistry,
} from "@/keyboard";
import { useKeyboardShortcutOverrides } from "@/hooks/use-keyboard-shortcut-overrides";
import { CORE_ACTIONS } from "./actions";
import { CORE_BINDINGS } from "./bindings";

/** The app shell's implementation of core actions that no mounted surface owns. */
export type CoreActionRuns = Readonly<Partial<Record<string, ActionHandler>>>;

interface RunsSlot {
  current: CoreActionRuns;
}

const DECLINED = { handled: false } as const;

const RunsSlotContext = createContext<RunsSlot | null>(null);

export interface CoreRegistries {
  scopes: ActionScopeStore;
  actions: ActionRegistry;
  keybindings: KeybindingRegistry;
}

function registerCore(runs: RunsSlot): CoreRegistries {
  const scopes = createActionScopeStore();
  const actions = createActionRegistry({ scopes });
  const keybindings = createKeybindingRegistry({ actions, scopes });
  for (const definition of CORE_ACTIONS) {
    actions.registerAction({
      ...definition,
      run: (invocation) => {
        const run = runs.current[definition.id];
        return run ? run(invocation) : DECLINED;
      },
    });
  }
  keybindings.registerBindings(CORE_BINDINGS);
  return { scopes, actions, keybindings };
}

/**
 * The app's registries with every `paseo/*` action and default binding, for
 * code that runs outside `CoreActionsProvider`. A core action with no entry in
 * `runs` and no mounted handler is declined.
 */
export function createCoreRegistries(runs: CoreActionRuns = {}): CoreRegistries {
  return registerCore({ current: runs });
}

/**
 * Creates the app's action and keybinding registries and registers every
 * `paseo/*` action and default shortcut, so Settings and badges see them
 * before any surface mounts. Mount it once, at the app root.
 */
export function CoreActionsProvider({ children }: { children: ReactNode }) {
  const [core] = useState(() => {
    const runs: RunsSlot = { current: {} };
    return { runs, ...registerCore(runs) };
  });
  const { overrides } = useKeyboardShortcutOverrides();

  useEffect(() => {
    core.keybindings.setOverrides(overrides);
  }, [core, overrides]);

  useEffect(() => () => core.keybindings.dispose(), [core]);

  return (
    <ActionRegistryProvider actions={core.actions} scopes={core.scopes}>
      <KeybindingRegistryProvider keybindings={core.keybindings}>
        <RunsSlotContext.Provider value={core.runs}>{children}</RunsSlotContext.Provider>
      </KeybindingRegistryProvider>
    </ActionRegistryProvider>
  );
}

/**
 * Supplies the `run` of core actions from the app shell. Each one runs after
 * every mounted handler declines, and reads the latest closure.
 */
export function useCoreActionRuns(runs: CoreActionRuns): void {
  const slot = useContext(RunsSlotContext);
  if (!slot) {
    throw new Error("useCoreActionRuns must be used within CoreActionsProvider");
  }
  useLayoutEffect(() => {
    slot.current = runs;
  });
}
