import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type PropsWithChildren,
  type ReactElement,
} from "react";
import { ActionScope, type ActionHandler, useActionHandler, useActionScope } from "@/actions";

interface ComposerKeyboardScopeValue {
  /**
   * The pane this composer sits in is the user's pane. Mouse-driven focus
   * restoration follows it; touch navigation does not restore editor focus.
   */
  isPaneFocused: boolean;
  /**
   * The composer takes input right now: keyboard actions, shortcuts, autocomplete,
   * and the fullscreen exit action. False while a compact overlay panel covers the
   * pane, which does not take pane focus, and while desktop Settings covers the
   * workspace.
   */
  isActiveComposer: boolean;
  /** The composer whose settings appear in Command Center. */
  isCommandCenterTarget: boolean;
}

interface ComposerKeyboardScopeContextValue extends ComposerKeyboardScopeValue {
  isInputFocused: boolean;
  /** The composer's message input gained or lost keyboard focus. */
  reportInputFocus: (focused: boolean) => void;
  /** Read on each dispatch: this composer runs the composer keys now. */
  takesKeys: () => boolean;
}

const ComposerKeyboardScopeContext = createContext<ComposerKeyboardScopeContextValue>({
  isPaneFocused: false,
  isActiveComposer: false,
  isCommandCenterTarget: false,
  isInputFocused: false,
  reportInputFocus: () => {},
  takesKeys: () => false,
});

/**
 * The active composer whose message input had keyboard focus last. Only one
 * input holds focus at a time, so one record serves every composer on screen.
 * It survives a blur, such as a click on the agent's timeline, and clears when
 * that composer deactivates or unmounts.
 */
let lastFocusedComposer: object | null = null;

/**
 * Every active composer activates its own `paseo/composer` scope, and the
 * composer's handlers below it belong to that activation.
 *
 * Several composers can be active at once, such as the main pane's and an
 * Explorer dock agent tab's. The one whose input had focus last takes the
 * composer keys. Until an active composer's input has had focus, the innermost
 * scope wins.
 */
export function ComposerKeyboardScopeProvider({
  isPaneFocused,
  isActiveComposer,
  isCommandCenterTarget,
  children,
}: PropsWithChildren<ComposerKeyboardScopeValue>): ReactElement {
  const [composer] = useState(() => ({}));
  const [isInputFocused, setInputFocused] = useState(false);
  useEffect(() => {
    if (isActiveComposer && isInputFocused) lastFocusedComposer = composer;
  }, [composer, isActiveComposer, isInputFocused]);
  useEffect(() => {
    if (!isActiveComposer) return;
    return () => {
      if (lastFocusedComposer === composer) lastFocusedComposer = null;
    };
  }, [composer, isActiveComposer]);
  const takesKeys = useCallback(
    () => isActiveComposer && (lastFocusedComposer === null || lastFocusedComposer === composer),
    [composer, isActiveComposer],
  );
  const value = useMemo(
    () => ({
      isPaneFocused,
      isActiveComposer,
      isCommandCenterTarget,
      isInputFocused,
      reportInputFocus: setInputFocused,
      takesKeys,
    }),
    [isPaneFocused, isActiveComposer, isCommandCenterTarget, isInputFocused, takesKeys],
  );
  const actionScope = useActionScope("paseo/composer", { active: isActiveComposer });
  return (
    <ComposerKeyboardScopeContext.Provider value={value}>
      <ActionScope activation={actionScope}>{children}</ActionScope>
    </ComposerKeyboardScopeContext.Provider>
  );
}

export function useComposerKeyboardScope(): ComposerKeyboardScopeContextValue {
  return useContext(ComposerKeyboardScopeContext);
}

/**
 * Runs `handler` for the composer's keyboard actions, such as Escape to
 * interrupt the agent, while this composer takes the composer keys.
 */
export function useComposerKeyboardActions(
  actionIds: string | readonly string[],
  handler: ActionHandler,
  options: { enabled?: boolean } = {},
): void {
  const { takesKeys } = useComposerKeyboardScope();
  const enabled = options.enabled ?? true;
  useActionHandler(actionIds, handler, { enabled: () => enabled && takesKeys() });
}
