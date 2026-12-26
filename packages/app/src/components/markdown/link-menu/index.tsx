import {
  createContext,
  useContext,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import type { GestureResponderEvent } from "react-native";
import type { LinkContextMenuEvent } from "react-native-enriched-markdown";
import { ContextMenu, useContextMenu } from "@/components/ui/context-menu";
import { isWeb } from "@/constants/platform";
import { useStableEvent } from "@/hooks/use-stable-event";
import { classifyBlockLine, createBlockScanState, findLineEnd } from "../block-scan";
import { findClosingFence } from "../math";
import { LinkMenuSurface } from "./internal/surface";
import type { LinkMenuLink, LinkMenuSubject, OpenedLink, Point } from "./internal/types";

export type { LinkMenuSubject, LinkMenuWorkspace } from "./internal/types";

/** Opens the menu for a link. False when the link has none, so the platform's own menu stays. */
type OpenLinkMenu = (link: LinkMenuLink, point: Point) => boolean;

const LinkMenuContext = createContext<OpenLinkMenu | null>(null);

export function useOpenLinkMenu(): OpenLinkMenu | null {
  return useContext(LinkMenuContext);
}

/** One menu for every link in a piece of Markdown. Adds no view of its own. */
export function LinkMenu({
  describeLink,
  children,
}: {
  describeLink: (link: LinkMenuLink) => LinkMenuSubject | null;
  children: ReactNode;
}) {
  const [opened, setOpened] = useState<OpenedLink | null>(null);
  // The surface holds its workspace's hooks, so it lives only as long as the menu is open.
  const handleOpenChange = useStableEvent((open: boolean) => {
    if (!open) setOpened(null);
  });
  return (
    <ContextMenu onOpenChange={handleOpenChange}>
      <LinkMenuHost describeLink={describeLink} setOpened={setOpened}>
        {children}
      </LinkMenuHost>
      {opened ? <LinkMenuSurface link={opened} /> : null}
    </ContextMenu>
  );
}

function LinkMenuHost({
  describeLink,
  setOpened,
  children,
}: {
  describeLink: (link: LinkMenuLink) => LinkMenuSubject | null;
  setOpened: Dispatch<SetStateAction<OpenedLink | null>>;
  children: ReactNode;
}) {
  const menu = useContextMenu();

  const open = useStableEvent((link: LinkMenuLink, point: Point) => {
    const subject = describeLink(link);
    if (!subject) return false;
    if (subject.kind === "link") {
      setOpened(subject);
    } else {
      // The menu opens on what the link says and settles on what the host finds.
      const lookup = subject.inspection.lookup();
      setOpened({ ...subject, lookup, found: null });
      void lookup.then((found) =>
        setOpened((current) =>
          current?.kind === "path" && current.lookup === lookup ? { ...current, found } : current,
        ),
      );
    }
    menu.setAnchorRect({ ...point, width: 0, height: 0 });
    menu.setOpen(true);
    return true;
  });

  return <LinkMenuContext.Provider value={open}>{children}</LinkMenuContext.Provider>;
}

/**
 * Long press and right click on a link, for the native text view. Web links open the menu
 * themselves, from their own right click.
 */
export function useLinkMenuLongPress(markdown: string) {
  const open = useOpenLinkMenu();
  // The long press event carries no position; the touch that started the press does.
  const touch = useRef<Point>({ x: 0, y: 0 });
  const onTouchStart = useStableEvent((event: GestureResponderEvent) => {
    touch.current = { x: event.nativeEvent.pageX, y: event.nativeEvent.pageY };
  });
  // The long press event does not say how the link was written either. One that is no
  // authored destination was recognized in the text.
  const onLinkLongPress = useStableEvent(({ url }: { url: string }) => {
    const sourceType = isAuthoredLink(markdown, url) ? "markdown" : "text";
    open?.({ url, sourceType }, touch.current);
  });
  const onLinkContextMenu = useStableEvent(
    ({ url, sourceType, pageX, pageY }: LinkContextMenuEvent) =>
      open?.({ url, sourceType }, { x: pageX, y: pageY }),
  );
  return useMemo(
    () => (isWeb ? null : { onTouchStart, onLinkLongPress, onLinkContextMenu }),
    [onTouchStart, onLinkLongPress, onLinkContextMenu],
  );
}

function isAuthoredLink(markdown: string, url: string): boolean {
  if (new RegExp(`\\]\\(\\s*<?${escapeRegExp(url)}`).test(markdown)) return true;
  const definition = new RegExp(
    `^\\s*\\[[^\\]]+\\]:\\s*(?:<)?${escapeRegExp(url)}(?:>)?(?:\\s|$|")`,
  );
  return hasReferenceDefinition(markdown, definition);
}

// A reference definition starts a block: it cannot continue a paragraph, and code
// holds none. The block scan keeps both cases out.
function hasReferenceDefinition(markdown: string, definition: RegExp): boolean {
  const state = createBlockScanState();
  let lineStart = 0;
  while (lineStart < markdown.length) {
    const { contentEnd, nextLineStart } = findLineEnd(markdown, lineStart);
    const continuesParagraph = state.inParagraph;
    const prevQuoteDepth = state.prevQuoteDepth;
    const line = classifyBlockLine(state, markdown, lineStart, contentEnd);
    if (line.kind === "fence") {
      const close = findClosingFence(
        markdown,
        nextLineStart,
        line.quoteDepth,
        line.maxCloseIndent,
        line.listMinIndent,
        line.char,
        line.length,
      );
      lineStart = close.closed ? close.closeLineEnd : close.exitedAt;
      continue;
    }
    if (line.kind !== "text") {
      lineStart = nextLineStart;
      continue;
    }
    const opensBlock = line.opensItem || !continuesParagraph || line.quoteDepth > prevQuoteDepth;
    if (opensBlock && definition.test(markdown.slice(line.contentStart, contentEnd))) return true;
    lineStart = nextLineStart;
  }
  return false;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
