import {
  createContext,
  useCallback,
  useContext,
  useRef,
  type ComponentProps,
  type ReactNode,
} from "react";
import { ScrollView, View, type CellRendererProps } from "react-native";
import { NestableScrollContainer } from "react-native-draggable-flatlist";
import { StyleSheet } from "react-native-unistyles";
import { SidebarToastClearance } from "@/components/sidebar/sidebar-toast-region";
import { isNative } from "@/constants/platform";

/** `listContent` pads its top by this much, which the scroll offset has to account for. */
const CONTENT_TOP_INSET = 2;

const RevealContext = createContext<((block: View) => Promise<void>) | null>(null);

/** The native container is a one-cell list, and that cell has to fill it like the content does. */
function FillingCell({ children, style, onLayout }: CellRendererProps<number>) {
  return (
    <View style={[style, FILL]} onLayout={onLayout}>
      {children}
    </View>
  );
}

const FILL = { flexGrow: 1 } as const;
const NATIVE_FILL_PROPS = { CellRendererComponent: FillingCell } as object;

function measure(view: View | null): Promise<{ y: number; height: number } | null> {
  if (!view) return Promise.resolve(null);
  return new Promise((resolve) => {
    view.measureInWindow((_x, y, _width, height) => resolve({ y, height }));
  });
}

/**
 * The scrolling body of the sidebar list. `footer` is its last item, held against the bottom
 * edge while the list is shorter than the sidebar.
 */
export function SidebarListScroll({
  children,
  footer,
  testID,
  nativeScrollProps,
}: {
  children: ReactNode;
  footer?: ReactNode;
  testID: string;
  nativeScrollProps?: object;
}) {
  const viewportRef = useRef<View>(null);
  const contentRef = useRef<View>(null);
  const scrollRef = useRef<ScrollView>(null);

  const reveal = useCallback(async (block: View) => {
    const [viewport, content, group] = await Promise.all([
      measure(viewportRef.current),
      measure(contentRef.current),
      measure(block),
    ]);
    if (!viewport || !content || !group) return;
    // Scroll until the group's end is in view, but never so far that its header leaves the top.
    const hidden = group.y + group.height - (viewport.y + viewport.height);
    const distance = Math.min(hidden, group.y - viewport.y);
    if (distance <= 0) return;
    const offset = viewport.y + CONTENT_TOP_INSET - content.y;
    scrollRef.current?.scrollTo({ y: offset + distance, animated: true });
  }, []);

  const content = (
    <View ref={contentRef} style={FILL} collapsable={false}>
      <RevealContext.Provider value={reveal}>
        {children}
        <View style={styles.footer}>{footer}</View>
      </RevealContext.Provider>
      <SidebarToastClearance />
    </View>
  );

  return (
    <View ref={viewportRef} style={styles.viewport} collapsable={false}>
      {isNative ? (
        <NestableScrollContainer
          {...nativeScrollProps}
          {...NATIVE_FILL_PROPS}
          // The container hands out the host scroll view, typed as gesture-handler's.
          ref={scrollRef as unknown as ComponentProps<typeof NestableScrollContainer>["ref"]}
          style={styles.viewport}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          testID={testID}
        >
          {content}
        </NestableScrollContainer>
      ) : (
        <ScrollView
          ref={scrollRef}
          style={styles.viewport}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          testID={testID}
        >
          {content}
        </ScrollView>
      )}
    </View>
  );
}

/**
 * For a sidebar group that opens from its header: call `expanding` as the user opens it, and
 * put `ref` and `onLayout` on the view holding the header and its rows. Rows that would land
 * below the visible area are scrolled into it.
 */
export function useSidebarGroupReveal() {
  const reveal = useContext(RevealContext);
  const ref = useRef<View>(null);
  // Only a press scrolls: a group restored as open must not move the list on load.
  const pending = useRef(false);
  const expanding = useCallback(() => {
    pending.current = true;
  }, []);
  const onLayout = useCallback(() => {
    if (!pending.current) return;
    pending.current = false;
    if (ref.current) void reveal?.(ref.current);
  }, [reveal]);
  return { ref, onLayout, expanding };
}

const styles = StyleSheet.create((theme) => ({
  viewport: {
    flex: 1,
  },
  listContent: {
    flexGrow: 1,
    paddingHorizontal: theme.spacing[2],
    // Optical inset: aligns the visible Pinned/Workspaces glyph edge with the
    // Schedules icon across the divider; their layout boxes have different insets.
    paddingTop: CONTENT_TOP_INSET,
    // Room for the sidebar toast comes from SidebarToastClearance at the end of the content.
    paddingBottom: theme.spacing[4],
  },
  footer: {
    marginTop: "auto",
  },
}));
