import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { View, type NativeSyntheticEvent, type TextLayoutEventData } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AppearanceText } from "@/appearance/text";
import { useChatFindSelectedMessageId } from "../selection";
import { ChatFindSurfaces } from "./context";
import type { FindSurfaceProps, MessageFindSurfaces } from "./message-surfaces";
import { findInText, textFindReport, type TextLine } from "./text";
import type { AttachedFindSurface, ChatFindRowProps, FindableTextProps } from "./types";

export { ChatFindSurfaces } from "./context";
export { MessageFindSurfaces } from "./message-surfaces";

interface Row {
  surfaces: MessageFindSurfaces;
  rowId: string;
  messageId: string;
  /** Marks the top of the row, which match positions are measured from. */
  anchor: RefObject<View | null>;
}

/** The row being searched; null in every other row, and while find is closed. */
const SearchedRow = createContext<Row | null>(null);
const NO_SURFACE: AttachedFindSurface = {};
const NO_PROPS: FindSurfaceProps = {};
const getNoProps = () => NO_PROPS;
const subscribeNothing = () => () => {};

export function ChatFindRow({ rowId, messageId, children }: ChatFindRowProps) {
  const surfaces = useContext(ChatFindSurfaces);
  const selected = useChatFindSelectedMessageId() === messageId;
  const anchor = useRef<View>(null);
  const row = useMemo(
    () => (surfaces && selected ? { surfaces, rowId, messageId, anchor } : null),
    [surfaces, selected, rowId, messageId],
  );
  // Runs after the layout effects of every surface the row mounted with.
  useLayoutEffect(() => row?.surfaces.mountRow(row.messageId), [row]);
  return (
    <SearchedRow.Provider value={row}>
      {row ? <View ref={anchor} collapsable={false} style={styles.anchor} /> : null}
      {children}
    </SearchedRow.Provider>
  );
}

export function useFindSurface(): AttachedFindSurface {
  const row = useContext(SearchedRow);
  const view = useRef<View>(null);
  const surface = useMemo(
    () =>
      row?.surfaces.createSurface({
        messageId: row.messageId,
        rowId: row.rowId,
        offset() {
          if (!view.current || !row.anchor.current) return 0;
          return (
            view.current.getBoundingClientRect().top -
            row.anchor.current.getBoundingClientRect().top
          );
        },
      }),
    [row],
  );
  useLayoutEffect(() => surface?.attach(), [surface]);
  const props = useSyncExternalStore(
    surface?.subscribe ?? subscribeNothing,
    surface?.getProps ?? getNoProps,
  );
  return useMemo(() => (surface ? { ...props, ref: view } : NO_SURFACE), [surface, props]);
}

function SearchedText({
  text,
  style,
  findQuery,
  findActiveIndex,
  onFindResult,
}: Omit<FindableTextProps, "children"> &
  Required<Pick<FindSurfaceProps, "findQuery" | "findActiveIndex">> &
  Pick<FindSurfaceProps, "onFindResult">) {
  const [layout, setLayout] = useState<{ text: string; lines: TextLine[] } | null>(null);
  const lines = layout?.text === text ? layout.lines : null;
  const handleTextLayout = useCallback(
    (event: NativeSyntheticEvent<TextLayoutEventData>) => {
      setLayout({ text, lines: event.nativeEvent.lines });
    },
    [text],
  );
  useEffect(() => {
    const report = textFindReport(text, findQuery, findActiveIndex, lines);
    if (report) onFindResult?.(report);
  }, [text, findQuery, findActiveIndex, lines, onFindResult]);
  const { active } = findInText(text, findQuery, findActiveIndex);
  return (
    <AppearanceText selectable style={style} onTextLayout={handleTextLayout}>
      {active ? (
        <>
          {active.before}
          <AppearanceText style={styles.match}>{active.match}</AppearanceText>
          {active.after}
        </>
      ) : (
        text
      )}
    </AppearanceText>
  );
}

/** Plain text that takes part in find, highlighting the active match only. */
export function FindableText({ text, style, children }: FindableTextProps) {
  const { ref, findQuery, findActiveIndex = -1, onFindResult } = useFindSurface();
  if (findQuery === undefined) return children;
  return (
    <View ref={ref} collapsable={false}>
      <SearchedText
        text={text}
        style={style}
        findQuery={findQuery}
        findActiveIndex={findActiveIndex}
        onFindResult={onFindResult}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  anchor: { position: "absolute", top: 0, left: 0, width: 0, height: 0 },
  match: { backgroundColor: theme.colors.statusWarning, color: theme.colors.surface0 },
}));
