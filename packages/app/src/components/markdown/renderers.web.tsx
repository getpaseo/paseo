import {
  forwardRef,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ComponentProps,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
} from "react";
import {
  registerKaTeXStyleLoader,
  type CodeBlockRendererProps,
  type LinkRendererProps,
  type MarkdownRenderers,
} from "react-native-enriched-markdown";
import { StyleSheet } from "react-native-unistyles";
import { buildInternalLinkRoute } from "@getpaseo/protocol/internal-link";
import { classifyLink } from "@getpaseo/protocol/link-classification";
import { parseFileProtocolUrl } from "@/assistant-file-links/parse";
import { useFileLink } from "@/assistant-file-links";
import {
  MARKDOWN_COPY_LINK_TITLE_ATTRIBUTE,
  MARKDOWN_COPY_RECOGNIZED_LINK_ATTRIBUTE,
} from "@/assistant-selection-copy/markup";
import { getIsElectron } from "@/constants/platform";
import { useForgeShorthand } from "@/git/forge-shorthand";
import { RenderErrorBoundary } from "@/components/render-error-boundary";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { useStableEvent } from "@/hooks/use-stable-event";
import { HostLinkHoverCardsContext, type HostLinkHoverCard } from "./host-link-hover-cards";
import { useOpenLinkMenu } from "./link-menu";
import { LinkModeContext } from "./link-mode";
import {
  hasLinkTooltipContent,
  LinkTooltipBody,
  resolveLinkTooltip,
  type LinkTooltipState,
} from "./link-tooltip";
import { FencedCodeBlock, useRenderedCodeFence } from "./fence";
import { isRecognizedLink, markdownLinkSource } from "./source";
import { WebBlockquote } from "./quote-block.web";

function WebCodeBlock(block: CodeBlockRendererProps) {
  const rendered = useRenderedCodeFence(block);
  return rendered ?? <FencedCodeBlock code={block.code} language={block.language} />;
}

// The library styles links inline, so a stylesheet :hover rule cannot underline them.
const LINK_HOVER_STYLE = { textDecoration: "underline" } as const;

/** A long address wraps instead of widening the message. */
function wrappingLinkStyle(style: CSSProperties | undefined): CSSProperties {
  return { ...style, overflowWrap: "anywhere" };
}

/** What every link that can be pressed shares: it wraps, and underlines under the pointer. */
function usePressableLinkProps(base: CSSProperties | undefined) {
  const [hovered, setHovered] = useState(false);
  const onMouseEnter = useCallback(() => setHovered(true), []);
  const onMouseLeave = useCallback(() => setHovered(false), []);
  const style = useMemo(
    () => ({
      ...wrappingLinkStyle(base),
      cursor: "pointer",
      ...(hovered ? LINK_HOVER_STYLE : null),
    }),
    [base, hovered],
  );
  return { style, onMouseEnter, onMouseLeave };
}

type WebLinkAppearanceProps = Pick<LinkRendererProps, "anchorProps" | "children">;

/** Link-styled text that does nothing: its address is still arriving, or will never be opened. */
function InertWebLink({ anchorProps, children }: WebLinkAppearanceProps) {
  const style = useMemo(() => wrappingLinkStyle(anchorProps.style), [anchorProps.style]);
  return <span style={style}>{children}</span>;
}

/**
 * An anchor without `href`, so neither a middle-click nor the browser's link menu can follow the
 * pressed text as a relative URL. The browser then gives it no focus, cursor or keyboard press.
 */
function PressOnlyWebLink({ anchorProps, children }: WebLinkAppearanceProps) {
  const pressableProps = usePressableLinkProps(anchorProps.style);
  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLAnchorElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.currentTarget.click();
  }, []);
  // Everything the library forwards except what navigates, or names where it would.
  const {
    href: _href,
    target: _target,
    rel: _rel,
    title: _title,
    onContextMenu: _onContextMenu,
    ...pressProps
  } = anchorProps;
  // Selection copy pastes it as the text the reply showed, like any link Paseo recognized.
  const copyProps = { [MARKDOWN_COPY_RECOGNIZED_LINK_ATTRIBUTE]: "true" };
  return (
    <a
      {...pressProps}
      {...copyProps}
      {...pressableProps}
      role="link"
      tabIndex={0}
      onKeyDown={handleKeyDown}
    >
      {children}
    </a>
  );
}

function WebLink(props: LinkRendererProps) {
  const mode = useContext(LinkModeContext)(props.link);
  if (mode === "inert") {
    return <InertWebLink anchorProps={props.anchorProps}>{props.children}</InertWebLink>;
  }
  if (mode === "press") {
    return <PressOnlyWebLink anchorProps={props.anchorProps}>{props.children}</PressOnlyWebLink>;
  }
  return <NavigableWebLink {...props} />;
}

function resolveWebAnchorHref(rawHref: string | undefined): string | undefined {
  if (!rawHref) return undefined;
  if (parseFileProtocolUrl(rawHref) || /^[A-Za-z]:[\\/]/.test(rawHref)) {
    return rawHref;
  }
  const classified = classifyLink(rawHref);
  if (classified.kind === "block") {
    // Blocked schemes and unroutable paseo:// links become inert spans.
    // Non-URL strings (reason === "invalid") stay intact for relative/workspace file paths.
    return classified.reason === "invalid" ? rawHref : undefined;
  }
  if (classified.kind === "internal") {
    // On plain browser Web, rewrite navigable paseo:// links to their in-app route so
    // middle-click opens a new Paseo Web tab instead of launching Desktop. On Electron,
    // keep paseo:// so setWindowOpenHandler routes it through the desktop opener.
    return getIsElectron() ? rawHref : buildInternalLinkRoute(classified.target);
  }
  return rawHref;
}

const LINK_HOVER_DELAY_MS = 400;

const styles = StyleSheet.create((theme) => ({
  // The tooltip's width limit. A plugin's card sets its own padding.
  linkCard: { maxWidth: 520 },
  // The tooltip's padding, for the tooltip text that a card which failed gives way to.
  tooltipCard: {
    maxWidth: 520,
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
  },
}));

interface LinkTooltipProps {
  state: LinkTooltipState;
  onHoverIn: () => void;
  children: ReactElement;
}

/** The anchor, with the tooltip that names where it goes. */
function LinkTooltip({ state, onHoverIn, children }: LinkTooltipProps) {
  if (state.skipTooltip) return children;
  return (
    <Tooltip delayDuration={LINK_HOVER_DELAY_MS}>
      <TooltipTrigger asChild onHoverIn={onHoverIn} onFocus={onHoverIn}>
        <InlineLinkTrigger>{children}</InlineLinkTrigger>
      </TooltipTrigger>
      {hasLinkTooltipContent(state) ? (
        <TooltipContent side="top" align="start" maxWidth={520}>
          <LinkTooltipBody title={state.title} destination={state.destination} />
        </TooltipContent>
      ) : null}
    </Tooltip>
  );
}

function warnCardFailed(error: unknown, componentStack: string | null | undefined): void {
  console.warn("[Plugins] Link hover card render failed", error, componentStack);
}

/**
 * The anchor, with the card a plugin draws in place of the tooltip. If the card throws, the card's
 * place shows the tooltip's text, and the anchor stays mounted.
 */
function LinkWithHoverCard({
  card,
  href,
  tooltipState,
  children,
}: {
  card: HostLinkHoverCard;
  href: string;
  tooltipState: LinkTooltipState;
  children: ReactElement;
}) {
  const renderTooltipBody = useCallback(
    () =>
      hasLinkTooltipContent(tooltipState) ? (
        <HoverCardContent
          placement="top"
          alignment="start"
          style={styles.tooltipCard}
          testID="link-hover-card-tooltip"
        >
          <LinkTooltipBody title={tooltipState.title} destination={tooltipState.destination} />
        </HoverCardContent>
      ) : null,
    [tooltipState],
  );
  return (
    <HoverCard openDelay={LINK_HOVER_DELAY_MS}>
      <HoverCardTrigger asChild closeOnPress focusWithin>
        <InlineLinkTrigger>{children}</InlineLinkTrigger>
      </HoverCardTrigger>
      <RenderErrorBoundary
        resetKeys={[card, href]}
        onError={warnCardFailed}
        renderError={renderTooltipBody}
      >
        <HoverCardContent
          placement="top"
          alignment="start"
          style={styles.linkCard}
          testID="plugin-link-hover-card"
        >
          {card.render(href)}
        </HoverCardContent>
      </RenderErrorBoundary>
    </HoverCard>
  );
}

function NavigableWebLink({ link, anchorProps, plainText, children }: LinkRendererProps) {
  const forgeShorthand = useForgeShorthand();
  const hoverCards = useContext(HostLinkHoverCardsContext);
  // The tooltip stays where no mouse-like pointer hovers, such as iPad Safari.
  const { finePointer } = usePointerCapabilities();
  // A forge reference like `#12` carries its web URL so hover, copy and new-tab opens work.
  const forgeUrl = link.sourceType === "text" ? forgeShorthand?.resolve(link.url) : null;
  const { tooltipPath, onHoverIn } = useFileLink(
    forgeUrl ? markdownLinkSource(forgeUrl) : markdownLinkSource(link.url, link.sourceType),
  );
  const rawDestination = forgeUrl ?? anchorProps.href;
  const resolvedHref = resolveWebAnchorHref(rawDestination);
  const cardHref = useMemo(() => {
    if (!hoverCards || !finePointer || !rawDestination) return null;
    const classified = classifyLink(rawDestination);
    return classified.kind === "web" ? classified.url : null;
  }, [finePointer, hoverCards, rawDestination]);
  const hoverCard = useMemo(
    () => (cardHref ? (hoverCards?.cardFor(cardHref) ?? null) : null),
    [cardHref, hoverCards],
  );
  const visibleText = plainText ?? null;
  const tooltipState = useMemo(
    () =>
      resolveLinkTooltip({
        forgeUrl,
        tooltipPath,
        rawDestination,
        rawTitle: anchorProps.title,
        visibleText,
      }),
    [anchorProps.title, forgeUrl, rawDestination, tooltipPath, visibleText],
  );
  const hasTooltipContent = hasLinkTooltipContent(tooltipState);
  const pressableProps = usePressableLinkProps(anchorProps.style);
  // Selection copy pastes a link Paseo recognized as the text the reply showed.
  const recognized = isRecognizedLink(link);
  const copyAnchorProps = useMemo(() => {
    const base =
      hasTooltipContent && anchorProps.title !== undefined
        ? {
            ...anchorProps,
            title: undefined,
            [MARKDOWN_COPY_LINK_TITLE_ATTRIBUTE]: anchorProps.title,
          }
        : anchorProps;
    return recognized ? { ...base, [MARKDOWN_COPY_RECOGNIZED_LINK_ATTRIBUTE]: "true" } : base;
  }, [anchorProps, hasTooltipContent, recognized]);
  const openLinkMenu = useOpenLinkMenu();
  const handleContextMenu = useStableEvent((event: MouseEvent) => {
    const point = { x: event.pageX, y: event.pageY };
    if (!openLinkMenu?.({ url: link.url, sourceType: link.sourceType }, point)) return;
    event.preventDefault();
    event.stopPropagation();
  });
  if (resolvedHref === undefined) {
    return <InertWebLink anchorProps={anchorProps}>{children}</InertWebLink>;
  }
  const anchor = (
    <a
      {...copyAnchorProps}
      {...pressableProps}
      href={resolvedHref}
      onContextMenu={handleContextMenu}
    >
      {children}
    </a>
  );
  if (hoverCard && cardHref) {
    return (
      <LinkWithHoverCard card={hoverCard} href={cardHref} tooltipState={tooltipState}>
        {anchor}
      </LinkWithHoverCard>
    );
  }
  return (
    <LinkTooltip state={tooltipState} onHoverIn={onHoverIn}>
      {anchor}
    </LinkTooltip>
  );
}
// TooltipTrigger also supplies native Pressable handlers; forward only DOM events.
// A View renders a div, which is invalid inside the library's prose paragraphs.
const InlineLinkTrigger = forwardRef<HTMLSpanElement, ComponentProps<"span">>(
  function InlineLinkTrigger(
    {
      children,
      onPointerEnter,
      onPointerLeave,
      onPointerDown,
      onClick,
      onMouseEnter,
      onMouseLeave,
      onFocus,
      onBlur,
    },
    ref,
  ) {
    return (
      <span
        ref={ref}
        onPointerEnter={onPointerEnter}
        onPointerDown={onPointerDown}
        onClick={onClick}
        onPointerLeave={onPointerLeave}
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
        onFocus={onFocus}
        onBlur={onBlur}
      >
        {children}
      </span>
    );
  },
);

registerKaTeXStyleLoader(async () => {
  const mod = await import("./katex-styles.web");
  mod.ensureKaTeXStyles();
});

export const WEB_RENDERERS: MarkdownRenderers = {
  codeBlock: WebCodeBlock,
  link: WebLink,
  blockquote: WebBlockquote,
};
