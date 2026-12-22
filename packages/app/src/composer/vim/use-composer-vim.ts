import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import type { MessageInputRef } from "@/composer/input/input";
import type { PromptModalEditing, PromptTokenizer } from "@/rich-text";
import { createComposerVim } from "./host";
import type { ComposerVimController, ComposerVimEditor, ComposerVimStatus } from "./types";

const NO_STATUS: ComposerVimStatus | null = null;
const noSubscription = () => () => {};

/**
 * Vim editing for one composer while the setting is on. Null otherwise, so a composer without
 * vim never builds the engine or reads its keys.
 */
export function useComposerVim(
  inputRef: RefObject<MessageInputRef | null>,
  enabled: boolean,
  tokenize: PromptTokenizer | undefined,
): ComposerVimController | null {
  // The tokenizer is a new function whenever the command list loads or a plugin adds commands.
  // The host must not be rebuilt for that, which would forget its mode, pending keys, marks and
  // undo grouping, so it reads the current one through a ref instead of closing over it.
  const tokenizeRef = useRef(tokenize);
  tokenizeRef.current = tokenize;
  // The editor reads and writes the input through its ref, so one object serves every instance.
  const editor = useMemo<ComposerVimEditor>(
    () => ({
      getSnapshot: () =>
        inputRef.current?.getInputSnapshot() ?? { text: "", selection: { start: 0, end: 0 } },
      replaceText: (text, selection) =>
        inputRef.current?.replaceText(text, selection, { undoable: true }),
      setSelection: (selection) => inputRef.current?.setSelection(selection),
      undo: () => inputRef.current?.undo(),
      redo: () => inputRef.current?.redo(),
      historyDepth: () => inputRef.current?.historyDepth() ?? { undo: 0, redo: 0 },
      tokenize: (text) => tokenizeRef.current?.(text) ?? [],
    }),
    [inputRef],
  );
  // The engine starts and stops with the effect, so a render that is discarded never leaves one.
  const [vim, setVim] = useState<ComposerVimController | null>(null);
  useEffect(() => {
    if (!enabled) {
      setVim(null);
      return;
    }
    const controller = createComposerVim(editor);
    if (!controller) return;
    setVim(controller);
    return () => {
      controller.dispose();
      setVim((current) => (current === controller ? null : current));
    };
  }, [editor, enabled]);
  return vim;
}

function sameStatus(a: ComposerVimStatus, b: ComposerVimStatus): boolean {
  return (
    a.mode === b.mode &&
    a.pending === b.pending &&
    a.selection?.start === b.selection?.start &&
    a.selection?.end === b.selection?.end &&
    a.selection?.head === b.selection?.head
  );
}

/**
 * What the editor shows for a vim status: the block cursor and the Visual selection in Normal and
 * Visual mode. Insert and Replace mode type as a plain field does, so they keep the caret.
 */
export function modalEditingFor(status: ComposerVimStatus | null): PromptModalEditing | undefined {
  if (!status || status.mode === "insert" || status.mode === "replace") return undefined;
  return { cursor: "block", selection: status.selection };
}

/** The mode and pending keys of a composer with vim, or null without vim. */
export function useComposerVimStatus(vim: ComposerVimController | null): ComposerVimStatus | null {
  const subscribe = useMemo(() => (vim ? vim.subscribe.bind(vim) : noSubscription), [vim]);
  // The snapshot keeps its identity while the status reads the same, as useSyncExternalStore expects.
  const last = useRef<ComposerVimStatus | null>(null);
  const getSnapshot = useCallback((): ComposerVimStatus | null => {
    const status = vim?.getStatus() ?? NO_STATUS;
    const previous = last.current;
    if (previous && status && sameStatus(previous, status)) return previous;
    last.current = status;
    return status;
  }, [vim]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
