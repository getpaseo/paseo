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
  /** The composer's message input gained or lost keyboard focus. */
  reportInputFocus: (focused: boolean) => void;
  /** Read on each dispatch: this composer runs the composer keys now. */
  takesKeys: () => boolean;
}

const ComposerKeyboardScopeContext = createContext<ComposerKeyboardScopeContextValue>({
  isPaneFocused: false,
  isActiveComposer: false,
  isCommandCenterTarget: false,
  reportInputFocus: () => {},
  takesKeys: () => false,
});

/**
 * The active composer whose message input has keyboard focus. Only one input
 * holds focus at a time, so one record serves every composer on screen.
 */
let focusedComposer: object | null = null;

/**
 * Every active composer activates its own `paseo/composer` scope, and the
 * composer's handlers below it belong to that activation.
 *
 * Several composers can be active at once, such as the main pane's and an
 * Explorer dock agent tab's. When one of them has its input focused, only that
 * one takes the composer keys. With no input focused, the innermost scope wins.
 */
export function ComposerKeyboardScopeProvider({
  isPaneFocused,
  isActiveComposer,
  isCommandCenterTarget,
  children,
}: PropsWithChildren<ComposerKeyboardScopeValue>): ReactElement {
  const [composer] = useState(() => ({}));
  const [isInputFocused, setInputFocused] = useState(false);
  const holdsFocus = isActiveComposer && isInputFocused;
  useEffect(() => {
    if (!holdsFocus) return;
    focusedComposer = composer;
    return () => {
      if (focusedComposer === composer) focusedComposer = null;
    };
  }, [composer, holdsFocus]);
  const takesKeys = useCallback(
    () => isActiveComposer && (focusedComposer === null || focusedComposer === composer),
    [composer, isActiveComposer],
  );
  const value = useMemo(
    () => ({
      isPaneFocused,
      isActiveComposer,
      isCommandCenterTarget,
      reportInputFocus: setInputFocused,
      takesKeys,
    }),
    [isPaneFocused, isActiveComposer, isCommandCenterTarget, takesKeys],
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
