import { createContext, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import type { GestureResponderEvent } from "react-native";
import type { LinkContextMenuEvent } from "react-native-enriched-markdown";
import { ContextMenu } from "@/components/ui/context-menu";
import type { Rect } from "@/components/ui/menu";
import { isWeb } from "@/constants/platform";
import { useStableEvent } from "@/hooks/use-stable-event";
import { classifyBlockLine, createBlockScanState, findLineEnd } from "../block-scan";
import { findClosingFence } from "../math";
import { LinkMenuSurface } from "./internal/surface";
import type { LinkMenuLink, LinkMenuSubject, OpenedLink, Point } from "./internal/types";

export type { LinkMenuSubject, LinkMenuWorkspace } from "./internal/types";

/** Opens the menu for a link. False when the link has none, so the platform's own menu stays. */
type OpenLinkMenu = (link: LinkMenuLink, point: Point) => boolean;

interface LinkMenuSession {
  link: OpenedLink;
  anchorRect: Rect;
  open: boolean;
}

const LinkMenuContext = createContext<OpenLinkMenu | null>(null);

export function useOpenLinkMenu(): OpenLinkMenu | null {
  return useContext(LinkMenuContext);
}

/** One menu for every link in a piece of Markdown. Adds no view or menu root while closed. */
export function LinkMenu({
  describeLink,
  children,
}: {
  describeLink: (link: LinkMenuLink) => LinkMenuSubject | null;
  children: ReactNode;
}) {
  const [session, setSession] = useState<LinkMenuSession | null>(null);

  const open = useStableEvent((link: LinkMenuLink, point: Point) => {
    const subject = describeLink(link);
    if (!subject) return false;
    const anchorRect: Rect = { ...point, width: 0, height: 0 };
    if (subject.kind === "link") {
      setSession({ link: subject, anchorRect, open: true });
    } else {
      // The menu opens on what the link says and settles on what the host finds.
      const lookup = subject.inspection.lookup();
      setSession({ link: { ...subject, lookup, found: null }, anchorRect, open: true });
      void lookup.then((found) =>
        setSession((current) =>
          current?.link.kind === "path" && current.link.lookup === lookup
            ? { ...current, link: { ...current.link, found } }
            : current,
        ),
      );
    }
    return true;
  });

  const handleOpenChange = useStableEvent((nextOpen: boolean) => {
    if (!nextOpen) {
      setSession((current) => (current ? { ...current, open: false } : null));
    }
  });

  const handleDismissed = useStableEvent(() => {
    setSession((current) => (current?.open ? current : null));
  });

  return (
    <LinkMenuContext.Provider value={open}>
      {children}
      {session ? (
        <ContextMenu
          open={session.open}
          anchorRect={session.anchorRect}
          enabledOnMobile
          onOpenChange={handleOpenChange}
        >
          <LinkMenuSurface link={session.link} onDismissed={handleDismissed} />
        </ContextMenu>
      ) : null}
    </LinkMenuContext.Provider>
  );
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
