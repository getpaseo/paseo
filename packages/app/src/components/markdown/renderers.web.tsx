import { Text, View } from "react-native";
import {
  forwardRef,
  isValidElement,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  registerKaTeXStyleLoader,
  type CodeBlockRendererProps,
  type LinkRendererProps,
  type MarkdownRenderers,
} from "react-native-enriched-markdown";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { buildInternalLinkRoute } from "@getpaseo/protocol/internal-link";
import { classifyLink } from "@getpaseo/protocol/link-classification";
import { parseFileProtocolUrl } from "@/assistant-file-links/parse";
import { useFileLink } from "@/assistant-file-links";
import { MARKDOWN_COPY_RECOGNIZED_LINK_ATTRIBUTE } from "@/assistant-selection-copy/markup";
import { getIsElectron } from "@/constants/platform";
import { useForgeShorthand } from "@/git/forge-shorthand";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { HighlightedCodeBlock } from "@/components/highlighted-code-block";
import type { Theme } from "@/styles/theme";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useOpenLinkMenu } from "./link-menu";
import { MermaidFence } from "./fence/mermaid";
import { isRecognizedLink, markdownLinkSource } from "./source";
import { PENDING_MARKDOWN_LINK } from "./streaming";
import { MarkdownStreamingContext } from "./streaming-context";
import { WebBlockquote } from "./quote-block.web";

const ThemedCodeBlock = withUnistyles(HighlightedCodeBlock);
const codeStyle = (theme: Theme) => ({
  inheritedStyles: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
  },
  textStyle: { backgroundColor: theme.colors.surface2, padding: 12, borderRadius: 8 },
});
function WebCodeBlock({ code, language }: CodeBlockRendererProps) {
  if (language?.toLowerCase() === "mermaid") return <MermaidFence code={code} />;
  return <ThemedCodeBlock code={code} language={language} uniProps={codeStyle} />;
}

// The library styles links inline, so a stylesheet :hover rule cannot underline them.
const LINK_HOVER_STYLE = { textDecoration: "underline" } as const;

function PendingWebLink({
  anchorProps,
  children,
}: Pick<LinkRendererProps, "anchorProps" | "children">) {
  const style = useMemo(
    () => ({ ...anchorProps.style, overflowWrap: "anywhere" as const }),
    [anchorProps.style],
  );
  return <span style={style}>{children}</span>;
}

function WebLink(props: LinkRendererProps) {
  const streaming = useContext(MarkdownStreamingContext);
  if (streaming && props.link.url === PENDING_MARKDOWN_LINK) {
    return <PendingWebLink anchorProps={props.anchorProps}>{props.children}</PendingWebLink>;
  }
  return <InteractiveWebLink {...props} />;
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

interface MarkdownAstNodeLike {
  type?: unknown;
  content?: unknown;
  children?: unknown;
}

function extractAstNodeText(node: MarkdownAstNodeLike): string | null {
  if (node.type === "SoftBreak" || node.type === "LineBreak") return " ";
  if (node.type === "Image" || node.type === "LatexMathInline") return null;
  if (typeof node.content === "string") return node.content;
  if (!Array.isArray(node.children)) return "";
  let result = "";
  for (const child of node.children) {
    if (!child || typeof child !== "object") return null;
    const part = extractAstNodeText(child as MarkdownAstNodeLike);
    if (part === null) return null;
    result += part;
  }
  return result;
}

function extractPlainText(children: ReactNode): string | null {
  if (children === null || children === undefined || typeof children === "boolean") {
    return "";
  }
  if (typeof children === "string" || typeof children === "number") {
    return String(children);
  }
  if (Array.isArray(children)) {
    let result = "";
    for (const child of children) {
      const part = extractPlainText(child);
      if (part === null) return null;
      result += part;
    }
    return result;
  }
  if (isValidElement(children)) {
    const props = children.props as { node?: unknown; children?: ReactNode } | null;
    if (!props) return null;
    if (props.node && typeof props.node === "object") {
      return extractAstNodeText(props.node as MarkdownAstNodeLike);
    }
    if ("children" in props) {
      return extractPlainText(props.children);
    }
  }
  return null;
}

function matchesLinkDestination(
  text: string,
  rawDestination: string | undefined,
  destination: string,
  isWebUrl: boolean,
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed === rawDestination || trimmed === destination) return true;
  if (!isWebUrl) return false;
  const classified = classifyLink(trimmed);
  return classified.kind === "web" && classified.url === destination;
}

interface WebLinkTooltipState {
  skipTooltip: boolean;
  title: string | null;
  destination: string | null;
}

function resolveWebLinkTooltip(input: {
  forgeUrl: string | null | undefined;
  tooltipPath: string | null;
  rawDestination: string | undefined;
  rawTitle: string | undefined;
  visibleText: string | null;
}): WebLinkTooltipState {
  const { forgeUrl, tooltipPath, rawDestination, rawTitle, visibleText } = input;
  const classifiedLink = classifyLink(rawDestination);
  const destinationTooltip =
    forgeUrl ?? tooltipPath ?? (classifiedLink.kind !== "block" ? classifiedLink.url : null);
  const title = rawTitle?.trim() || null;
  const isWebUrl = !forgeUrl && !tooltipPath && classifiedLink.kind === "web";

  if (
    !forgeUrl &&
    !tooltipPath &&
    !title &&
    destinationTooltip !== null &&
    visibleText !== null &&
    matchesLinkDestination(visibleText, rawDestination, destinationTooltip, isWebUrl)
  ) {
    return { skipTooltip: true, title: null, destination: null };
  }

  const showDestination =
    destinationTooltip !== null &&
    (!title || !matchesLinkDestination(title, rawDestination, destinationTooltip, isWebUrl));

  return {
    skipTooltip: false,
    title,
    destination: showDestination ? destinationTooltip : null,
  };
}

function WebLinkTooltipBody({
  title,
  destination,
}: {
  title: string | null;
  destination: string | null;
}) {
  if (title && destination) {
    return (
      <View style={styles.tooltipBody}>
        <Text selectable={false} style={styles.tooltipTitle}>
          {title}
        </Text>
        <Text selectable={false} style={styles.tooltipDestination}>
          {destination}
        </Text>
      </View>
    );
  }
  return (
    <Text selectable={false} style={styles.tooltipPath}>
      {title ?? destination}
    </Text>
  );
}

function InteractiveWebLink({ link, anchorProps, children }: LinkRendererProps) {
  const forgeShorthand = useForgeShorthand();
  // A forge reference like `#12` carries its web URL so hover, copy and new-tab opens work.
  const forgeUrl = link.sourceType === "text" ? forgeShorthand?.resolve(link.url) : null;
  const { tooltipPath, onHoverIn } = useFileLink(
    forgeUrl ? markdownLinkSource(forgeUrl) : markdownLinkSource(link.url, link.sourceType),
  );
  const rawDestination = forgeUrl ?? anchorProps.href;
  const resolvedHref = resolveWebAnchorHref(rawDestination);
  const visibleText = useMemo(() => extractPlainText(children), [children]);
  const tooltipState = useMemo(
    () =>
      resolveWebLinkTooltip({
        forgeUrl,
        tooltipPath,
        rawDestination,
        rawTitle: anchorProps.title,
        visibleText,
      }),
    [anchorProps.title, forgeUrl, rawDestination, tooltipPath, visibleText],
  );
  const hasTooltipContent =
    !tooltipState.skipTooltip && (tooltipState.title !== null || tooltipState.destination !== null);
  const [hovered, setHovered] = useState(false);
  const handleMouseEnter = useCallback(() => setHovered(true), []);
  const handleMouseLeave = useCallback(() => setHovered(false), []);
  const anchorStyle = useMemo(
    () => ({
      ...anchorProps.style,
      overflowWrap: "anywhere" as const,
      ...(hovered && resolvedHref !== undefined ? LINK_HOVER_STYLE : null),
    }),
    [anchorProps.style, hovered, resolvedHref],
  );
  // Selection copy pastes a link Paseo recognized as the text the reply showed.
  const recognized = isRecognizedLink(link);
  const copyAnchorProps = useMemo(() => {
    const base = hasTooltipContent ? { ...anchorProps, title: undefined } : anchorProps;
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
    return <span style={anchorStyle}>{children}</span>;
  }
  const anchor = (
    <a
      {...copyAnchorProps}
      href={resolvedHref}
      style={anchorStyle}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onContextMenu={handleContextMenu}
    >
      {children}
    </a>
  );
  if (tooltipState.skipTooltip) {
    return anchor;
  }
  return (
    <Tooltip delayDuration={400}>
      <TooltipTrigger asChild onHoverIn={onHoverIn} onFocus={onHoverIn}>
        <InlineLinkTrigger>{anchor}</InlineLinkTrigger>
      </TooltipTrigger>
      {hasTooltipContent ? (
        <TooltipContent side="top" align="start" maxWidth={520}>
          <WebLinkTooltipBody title={tooltipState.title} destination={tooltipState.destination} />
        </TooltipContent>
      ) : null}
    </Tooltip>
  );
}
// TooltipTrigger also supplies native Pressable handlers; forward only DOM events.
// A View renders a div, which is invalid inside the library's prose paragraphs.
const InlineLinkTrigger = forwardRef<HTMLSpanElement, ComponentProps<"span">>(
  function InlineLinkTrigger(
    { children, onPointerEnter, onPointerLeave, onMouseEnter, onMouseLeave, onFocus, onBlur },
    ref,
  ) {
    return (
      <span
        ref={ref}
        onPointerEnter={onPointerEnter}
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
const styles = StyleSheet.create((theme) => ({
  tooltipBody: {
    gap: theme.spacing[0.5],
  },
  tooltipPath: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
  tooltipTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  tooltipDestination: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
}));

registerKaTeXStyleLoader(async () => {
  const mod = await import("./katex-styles.web");
  mod.ensureKaTeXStyles();
});

export const WEB_RENDERERS: MarkdownRenderers = {
  codeBlock: WebCodeBlock,
  link: WebLink,
  blockquote: WebBlockquote,
};
