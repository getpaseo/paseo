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
  type ActionRegistry,
  type ActionScopeStore,
  type OrderOwners,
} from "@/actions";
import {
  createKeybindingRegistry,
  KeybindingRegistryProvider,
  type KeybindingRegistry,
} from "@/keyboard";
import { useKeyboardShortcutOverrides } from "@/hooks/use-keyboard-shortcut-overrides";
import { CORE_ACTIONS } from "./actions";
import { APP_SHELL_ACTION_IDS, type AppShellActionId, type AppShellRuns } from "./app-shell-runs";
import { CORE_BINDINGS } from "./bindings";

/** The app shell's runs; empty until the shell mounts. */
interface RunsSlot {
  current: Partial<AppShellRuns>;
}

const APP_SHELL_ACTIONS: ReadonlySet<string> = new Set(APP_SHELL_ACTION_IDS);

function isAppShellAction(actionId: string): actionId is AppShellActionId {
  return APP_SHELL_ACTIONS.has(actionId);
}

const DECLINED = { handled: false } as const;

const RunsSlotContext = createContext<RunsSlot | null>(null);

export interface CoreRegistries {
  scopes: ActionScopeStore;
  actions: ActionRegistry;
  keybindings: KeybindingRegistry;
}

function registerCore(runs: RunsSlot, orderOwners?: OrderOwners): CoreRegistries {
  const scopes = createActionScopeStore();
  const actions = createActionRegistry({ scopes, ...(orderOwners ? { orderOwners } : {}) });
  const keybindings = createKeybindingRegistry({ actions, scopes });
  // Only the app shell's actions get a `run`. An action a mounted surface runs
  // must stay unavailable while no surface handles it, so its chords do not
  // reserve a prefix another shortcut uses.
  for (const definition of CORE_ACTIONS) {
    const actionId = definition.id;
    if (!isAppShellAction(actionId)) {
      actions.registerAction(definition);
      continue;
    }
    actions.registerAction({
      ...definition,
      run: (invocation) => {
        const run = runs.current[actionId];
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
export function createCoreRegistries(runs: Partial<AppShellRuns> = {}): CoreRegistries {
  return registerCore({ current: runs });
}

/**
 * Creates the app's action and keybinding registries and registers every
 * `paseo/*` action and default shortcut, so Settings and badges see them
 * before any surface mounts. Mount it once, at the app root. `orderOwners`
 * picks which owner's `run` an action with several owners tries first.
 */
export function CoreActionsProvider({
  orderOwners,
  children,
}: {
  orderOwners?: OrderOwners;
  children: ReactNode;
}) {
  const [core] = useState(() => {
    const runs: RunsSlot = { current: {} };
    return { runs, ...registerCore(runs, orderOwners) };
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
export function useCoreActionRuns(runs: AppShellRuns): void {
  const slot = useContext(RunsSlotContext);
  if (!slot) {
    throw new Error("useCoreActionRuns must be used within CoreActionsProvider");
  }
  useLayoutEffect(() => {
    slot.current = runs;
  });
}
