import {
  createContext,
  Fragment,
  useEffect,
  memo,
  useCallback,
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type RefObject,
} from "react";
import type { View } from "react-native";
import { useTranslation } from "react-i18next";
import { decodeString } from "micromark-util-decode-string";
import {
  EnrichedMarkdownText,
  type ImageContextMenuEvent,
  type LinkPressEvent,
  type MarkdownStyle,
  type TextContextMenuItem,
} from "react-native-enriched-markdown";
import { withUnistyles } from "react-native-unistyles";
import { useFindSurface } from "@/agent-stream/chat-find/surface";
import {
  useAssistantFileLinkActions,
  useAssistantFileLinkEnvironment,
  type AssistantFileLinkSource,
} from "@/assistant-file-links";
import type { MarkdownPhase } from "@/hooks/use-revealed-text";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useLeavePluginOverlay } from "@/plugins/overlay-leave";
import { matchCommandLink, useAgentCommandHints, type CommandHints } from "@/agent-commands";
import { useForgeShorthand } from "@/git/forge-shorthand";
import { classifyLink } from "@getpaseo/protocol/link-classification";
import { pluginOverviewUrl } from "@getpaseo/protocol/plugin-overview";
import { openExternalUrl } from "@/utils/open-external-url";
import type { MarkdownMatcherPattern } from "@/markdown-matchers/pattern";
import { useOptionalToast } from "@/contexts/toast-context";
import { AttachmentLightbox, type ImageLightboxSource } from "@/components/attachment-lightbox";
import { supportsImageContextMenu, useImageContextMenu } from "@/components/image-context-menu";
import type { Theme } from "@/styles/theme";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { MARKDOWN_BLOCK_GAP } from "@/styles/density";
import { MarkdownBlockStack } from "./block-stack";
import {
  LinkMenu,
  useLinkMenuLongPress,
  type LinkMenuSubject,
  type LinkMenuWorkspace,
} from "./link-menu";
import { LinkHover, useLinkHover, type LinkHoverSubject } from "./link-hover";
import { WEB_RENDERERS } from "./renderers";
import { createMarkdownStyles } from "./styles";
import {
  PENDING_MARKDOWN_IMAGE,
  type MarkdownDestinations,
  type PreparedMarkdownSource,
} from "./source";
import {
  createStreamingMarkdownSplitter,
  createStreamingMarkdownStabilizer,
  PENDING_MARKDOWN_LINK,
  unsplitMarkdown,
} from "./streaming";
import {
  finalizeImageFreeMarkdownSource,
  retainEphemeralMarkdownOccurrence,
  usePreparedMarkdownSource,
  useResolvedMarkdownImages,
  type MarkdownImageContext,
  type ResolvedMarkdownSource,
} from "./images";
import { useMarkdownOccurrenceContext } from "./occurrence-context";
import { CodeFenceDocument, CodeFenceRegistryContext, useCodeFenceSegments } from "./fence";
import { HostMarkdownMatchersContext } from "./host-matchers";
import { parseHeadingFragment, scrollToMarkdownHeading } from "./heading-link";
import { LinkModeContext, type LinkMode } from "./link-mode";

const MarkdownDocumentContext = createContext<RefObject<View | null> | null>(null);

export type { MarkdownDestinations };
export type MarkdownSoftBreaks = "break" | "join";

/** Extra links in prose, supplied by whoever renders the Markdown. Paseo's own links win. */
export interface MarkdownMatchers {
  /** Recognized in this order. Pass a stable array. */
  readonly patterns: readonly MarkdownMatcherPattern[];
  /** What pressing `matchedText` does, or null when none of the matchers owns it. */
  pressFor(matchedText: string): MarkdownMatcherPress | null;
  /**
   * Replaces the static `linkVariants`, whose entry would match any text first. Absent when every
   * match looks like a link.
   */
  linkVariants?(options: MarkdownLinkVariantOptions): MarkdownLinkVariants;
}

/** `leave` closes the plugin overlay the pressed link is in, for a press that goes elsewhere. */
export type MarkdownMatcherPress = (leave: () => void) => void | Promise<void>;

export type MarkdownLinkVariants = NonNullable<MarkdownStyle["linkVariants"]>;

export interface MarkdownLinkVariantOptions {
  theme: Theme;
  /** The color of the surrounding prose. */
  proseColor: string;
  /** From the prepared Markdown source. Paseo's own links keep the link look. */
  builtInLinkPattern: string;
}

const ThemedMarkdown = withUnistyles(EnrichedMarkdownText);
const MD4C_FLAGS = { latexMath: true, hardSoftBreaks: true, admonitions: true };
const JOINED_SOFT_BREAKS_MD4C_FLAGS = { ...MD4C_FLAGS, hardSoftBreaks: false };

const markdownStyle =
  ({ compact, muted, blockGap }: { compact: boolean; muted: boolean; blockGap: number }) =>
  (theme: Theme) =>
    createMarkdownStyles(theme, {
      compact,
      muted,
      blockGap,
    });
const regularCompactLayoutStyle = markdownStyle({
  compact: false,
  muted: false,
  blockGap: MARKDOWN_BLOCK_GAP.compact,
});
const regularWideLayoutStyle = markdownStyle({
  compact: false,
  muted: false,
  blockGap: MARKDOWN_BLOCK_GAP.wide,
});
const compactCompactLayoutStyle = markdownStyle({
  compact: true,
  muted: false,
  blockGap: MARKDOWN_BLOCK_GAP.compact,
});
const compactWideLayoutStyle = markdownStyle({
  compact: true,
  muted: false,
  blockGap: MARKDOWN_BLOCK_GAP.wide,
});
const compactMutedCompactLayoutStyle = markdownStyle({
  compact: true,
  muted: true,
  blockGap: MARKDOWN_BLOCK_GAP.compact,
});
const compactMutedWideLayoutStyle = markdownStyle({
  compact: true,
  muted: true,
  blockGap: MARKDOWN_BLOCK_GAP.wide,
});

function pickMarkdownStyle({
  compact,
  muted,
  isCompactLayout,
}: {
  compact: boolean;
  muted: boolean;
  isCompactLayout: boolean;
}) {
  if (!compact) return isCompactLayout ? regularCompactLayoutStyle : regularWideLayoutStyle;
  if (muted) {
    return isCompactLayout ? compactMutedCompactLayoutStyle : compactMutedWideLayoutStyle;
  }
  return isCompactLayout ? compactCompactLayoutStyle : compactWideLayoutStyle;
}

/** The caller's matchers, or else those the surface registered for this host. */
function useActiveMatchers(matchers: MarkdownMatchers | undefined, serverId: string | undefined) {
  const surface = useContext(HostMarkdownMatchersContext);
  if (matchers) return matchers;
  return surface && surface.serverId === serverId ? surface.matchers : undefined;
}

/** `style`, with its link variants replaced when a matcher draws its own. */
function useMatcherStyle(
  style: ReturnType<typeof pickMarkdownStyle>,
  matchers: MarkdownMatchers | undefined,
  builtInLinkPattern: string,
) {
  return useMemo(() => {
    if (!matchers?.linkVariants) return style;
    return (theme: Theme) => {
      const styles = style(theme);
      const linkVariants = matchers.linkVariants?.({
        theme,
        proseColor: styles.markdownStyle.paragraph.color,
        builtInLinkPattern,
      });
      return { ...styles, markdownStyle: { ...styles.markdownStyle, linkVariants } };
    };
  }, [style, matchers, builtInLinkPattern]);
}

export interface MarkdownRendererProps extends MarkdownImageContext {
  text: string;
  compact?: boolean;
  /** Muted text colour. Compact surfaces only. */
  muted?: boolean;
  selectable?: boolean;
  /** Whether `text` may still grow, because more arrives or paced text is not all shown. */
  streaming?: boolean;
  agentCommands?: boolean;
  /** Extra items for the native selection menu. */
  contextMenuItems?: TextContextMenuItem[];
  /**
   * Which link and image destinations are allowed.
   * - `"host"` (default): host/workspace file links, host images, and web URLs.
   * - `"https"`: absolute `https://` links and images only; never reads host files or recognizes local paths.
   */
  destinations?: MarkdownDestinations;
  /** Recognize workspace forge references such as `#123` when a forge context is present. Defaults to `true`. */
  forgeShorthand?: boolean;
  /** Whether single newlines inside a paragraph break the line (`"break"`, default) or join into one line (`"join"`). */
  softBreaks?: MarkdownSoftBreaks;
  /**
   * Matches get no link menu. Omit to use the matchers of the host's plugins, inside a
   * `PluginMarkdownSurface`.
   */
  matchers?: MarkdownMatchers;
  /** Stable occurrence identity for workspace image acquisitions across virtualization remounts. */
  occurrenceKey?: string;
}

/** All Markdown surfaces share the same engine and source adaptation. */
export const MarkdownRenderer = memo(function MarkdownRenderer(props: MarkdownRendererProps) {
  const documentRef = useRef<View>(null);
  const splitRef = useRef<ReturnType<typeof createStreamingMarkdownSplitter> | null>(null);
  const stabilizeTailRef = useRef<
    ReturnType<typeof createStreamingMarkdownStabilizer>["stabilize"] | null
  >(null);
  // Head and tail are one message: an image keeps its acquisition when its block moves into the head.
  const ownOccurrence = useId();
  const occurrenceContext = useMarkdownOccurrenceContext();
  const stableOccurrence = props.occurrenceKey ?? occurrenceContext.occurrenceKey;
  const isEphemeral = stableOccurrence === undefined || occurrenceContext.ephemeral === true;
  const imageOccurrence = stableOccurrence ?? ownOccurrence;
  useEffect(
    () => (isEphemeral ? retainEphemeralMarkdownOccurrence(imageOccurrence) : undefined),
    [imageOccurrence, isEphemeral],
  );
  const Part = props.agentCommands ? CommandMarkdownPart : MarkdownPart;
  const registry = useContext(CodeFenceRegistryContext);
  // A message that never streamed is one document. One that did keeps its fences where they are.
  if (props.streaming) splitRef.current ??= createStreamingMarkdownSplitter();
  const { head, tail } =
    splitRef.current?.(props.text, {
      fenceLanguages: registry.languages(),
      streaming: props.streaming === true,
    }) ?? unsplitMarkdown(props.text);
  // Every part has the message's phase, also a closed one whose own text no longer streams.
  const messagePhase = props.streaming ? "streaming" : "complete";
  // The first part stays mounted from the first streamed frame to the completed message, and a part
  // with a rendered fence from the fence's first frame, so completion and every boundary move
  // re-render them instead of replacing them. That needs one list of children. Sealed head
  // parts keep their text, so they do not render again.
  const parts = head.map((part) => (
    <Part
      key={part.key}
      {...props}
      text={part.text}
      streaming={false}
      messagePhase={messagePhase}
      holdsFence={part.holdsFence}
      imageOccurrence={imageOccurrence}
      ephemeralOccurrence={isEphemeral}
    />
  ));
  if (tail && head.length === 0) {
    // Without a head, the whole message is the first part.
    parts.push(
      <Part
        key={tail.key}
        {...props}
        messagePhase={messagePhase}
        holdsFence={tail.holdsFence}
        imageOccurrence={imageOccurrence}
        ephemeralOccurrence={isEphemeral}
      />,
    );
  } else if (tail) {
    const stableTail = (stabilizeTailRef.current ??= createStreamingMarkdownStabilizer().stabilize)(
      tail.text,
    );
    if (stableTail.trim().length > 0) {
      parts.push(
        <Part
          key={tail.key}
          {...props}
          text={stableTail}
          revealedText={props.text}
          streaming
          messagePhase={messagePhase}
          preStabilized
          holdsFence={tail.holdsFence}
          imageOccurrence={imageOccurrence}
          ephemeralOccurrence={isEphemeral}
        />,
      );
    }
  }
  return (
    <MarkdownDocumentContext.Provider value={documentRef}>
      <MarkdownBlockStack ref={documentRef} documentRoot>
        {parts}
      </MarkdownBlockStack>
    </MarkdownDocumentContext.Provider>
  );
});

interface MarkdownPartProps extends MarkdownRendererProps {
  /** The phase of the whole message. `streaming` is about this part's own text. */
  messagePhase: MarkdownPhase;
  preStabilized?: boolean;
  /** The message as it has arrived, for a part whose `text` was stabilized. */
  revealedText?: string;
  /** Whether a renderer may draw one of its fences. Its first image must not remount the fence. */
  holdsFence: boolean;
  /** Identity of the message's image acquisitions, shared by its parts. */
  imageOccurrence: string;
  ephemeralOccurrence?: boolean;
}

const CommandMarkdownPart = memo(function CommandMarkdownPart(props: MarkdownPartProps) {
  const commandHints = useAgentCommandHints();
  return <MarkdownPart {...props} commandHints={commandHints} />;
});

type ReadMarkdownLink =
  | { kind: "web"; url: string }
  | { kind: "command"; command: string }
  | { kind: "heading"; fragment: string }
  | { kind: "source"; source: AssistantFileLinkSource }
  | { kind: "matcher"; press: MarkdownMatcherPress }
  | { kind: "inert" };

function linkModeOf({ kind }: ReadMarkdownLink): LinkMode {
  if (kind === "inert") return "inert";
  if (kind === "heading") return "heading";
  return kind === "matcher" || kind === "command" ? "press" : "navigate";
}

/** The text view, with the link menu's native gestures and GPUI hover tooltips. */
function MarkdownText(props: ComponentProps<typeof ThemedMarkdown> & { markdown: string }) {
  const linkMenuGestures = useLinkMenuLongPress(props.markdown);
  const linkHoverHandlers = useLinkHover();
  const findSurface = useFindSurface();
  return (
    <ThemedMarkdown {...props} {...linkMenuGestures} {...linkHoverHandlers} {...findSurface} />
  );
}

function resolveHostMarkdownWorkspaceRoot(
  destinations: MarkdownDestinations,
  imageContext: MarkdownImageContext,
  environment: ReturnType<typeof useAssistantFileLinkEnvironment>,
): string | undefined {
  if (destinations === "https") return undefined;
  const environmentMatchesHost =
    !imageContext.serverId || imageContext.serverId === environment.serverId;
  return (
    imageContext.workspaceRoot ?? (environmentMatchesHost ? environment.workspaceRoot : undefined)
  );
}

export function resolveHostImageContext(
  destinations: MarkdownDestinations,
  imageContext: MarkdownImageContext,
  environment: ReturnType<typeof useAssistantFileLinkEnvironment>,
): MarkdownImageContext {
  if (destinations === "https") return {};
  const environmentMatchesHost =
    !imageContext.serverId || imageContext.serverId === environment.serverId;
  const workspaceRoot = resolveHostMarkdownWorkspaceRoot(destinations, imageContext, environment);
  const client =
    imageContext.client ??
    (environmentMatchesHost && environment.client?.readFileConditional
      ? {
          readFileConditional: environment.client.readFileConditional.bind(environment.client),
        }
      : undefined);
  return {
    ...imageContext,
    serverId: imageContext.serverId ?? environment.serverId,
    workspaceRoot,
    client,
  };
}

function resolveLinkMenuWorkspace(
  environment: ReturnType<typeof useAssistantFileLinkEnvironment>,
  httpsOnly: boolean,
): LinkMenuWorkspace | null {
  if (httpsOnly || !environment.workspaceRoot) return null;
  if (environment.workspace) {
    return { workspace: environment.workspace, workspaceRoot: environment.workspaceRoot };
  }
  if (!environment.serverId) return null;
  return {
    workspace: null,
    serverId: environment.serverId,
    workspaceRoot: environment.workspaceRoot,
  };
}

interface MarkdownPartBodyProps {
  source: ResolvedMarkdownSource;
  text: string;
  compact: boolean;
  muted: boolean;
  selectable: boolean;
  streaming: boolean;
  messagePhase: MarkdownPhase;
  httpsOnly: boolean;
  softBreaks: MarkdownSoftBreaks;
  /** Extra items for the native selection menu. */
  contextMenuItems?: TextContextMenuItem[];
  revealedText?: string;
  commandHints: CommandHints | null;
  activeForgeShorthand: ReturnType<typeof useForgeShorthand>;
  activeMatchers: MarkdownMatchers | undefined;
  environment: ReturnType<typeof useAssistantFileLinkEnvironment>;
  onImagePress?: (event: { url: string }) => void;
}

function MarkdownPartBody({
  source,
  text,
  compact,
  muted,
  selectable,
  streaming,
  messagePhase,
  httpsOnly,
  softBreaks,
  contextMenuItems,
  revealedText,
  commandHints,
  activeForgeShorthand,
  activeMatchers,
  environment,
  onImagePress,
}: MarkdownPartBodyProps) {
  const { markdown, imageSources, linkRecognition, linkSource, isBuiltInLink } = source;
  const { builtInLinkPattern } = source;
  const actions = useAssistantFileLinkActions();
  const documentRef = useContext(MarkdownDocumentContext);
  const { t } = useTranslation();
  const toast = useOptionalToast();
  // Read where the link is drawn: an overlay can open inside the surface that owns the matchers.
  const leaveOverlay = useLeavePluginOverlay();
  // A match at the end of a live reply may still be arriving: `ENG-4`, then `ENG-412`. A match
  // is rendered text, so it is compared with the source's escapes and references decoded.
  const arriving = useMemo(
    () => (streaming && activeMatchers ? decodeString(revealedText ?? text) : null),
    [streaming, activeMatchers, revealedText, text],
  );
  // What a link is, for presenting it, pressing it and its menu alike. A new function whenever
  // an answer can change, so that Web links are drawn again.
  const readLink = useCallback(
    ({ url, sourceType }: LinkPressEvent): ReadMarkdownLink => {
      if (streaming && url === PENDING_MARKDOWN_LINK) return { kind: "inert" };
      const command = commandHints && matchCommandLink(url, sourceType, commandHints.names);
      if (command) return { kind: "command", command };
      const forgeUrl = sourceType === "text" ? activeForgeShorthand?.resolve(url) : null;
      if (forgeUrl) return { kind: "web", url: forgeUrl };
      const matcherPress =
        activeMatchers && sourceType === "text" && !isBuiltInLink(url)
          ? activeMatchers.pressFor(url)
          : null;
      if (matcherPress) {
        if (arriving?.endsWith(url)) return { kind: "inert" };
        return { kind: "matcher", press: matcherPress };
      }
      if (httpsOnly) {
        // The parser still autolinks bare http, www and email text; only https links open.
        const safe = pluginOverviewUrl(url);
        return safe ? { kind: "web", url: safe } : { kind: "inert" };
      }
      const headingFragment = sourceType === "markdown" ? parseHeadingFragment(url) : null;
      if (headingFragment !== null) {
        return { kind: "heading", fragment: headingFragment };
      }
      return { kind: "source", source: linkSource(url, sourceType) };
    },
    [
      streaming,
      commandHints,
      activeForgeShorthand,
      activeMatchers,
      isBuiltInLink,
      arriving,
      httpsOnly,
      linkSource,
    ],
  );
  const linkMode = useCallback((link: LinkPressEvent) => linkModeOf(readLink(link)), [readLink]);
  const pressLink = useStableEvent((event: LinkPressEvent) => {
    const link = readLink(event);
    if (link.kind === "web") {
      void openExternalUrl(link.url).catch((error) => {
        console.warn("[MarkdownRenderer] Failed to open external URL", error);
        toast?.error(t("workspace.linkActions.openFailed"));
      });
    } else if (link.kind === "command") {
      commandHints?.insert(link.command);
    } else if (link.kind === "heading") {
      scrollToMarkdownHeading(documentRef?.current, link.fragment);
    } else if (link.kind === "source") {
      actions.open(link.source, "preferred");
    } else if (link.kind === "matcher") {
      // Pressed synchronously, so the matcher can still open a browser tab.
      void (async () => link.press(leaveOverlay))().catch((error) => {
        console.warn("[MarkdownRenderer] Markdown matcher press failed", error);
        toast?.error(error instanceof Error ? error.message : String(error));
      });
    }
  });
  const describeLink = useStableEvent((pressed: LinkPressEvent): LinkMenuSubject | null => {
    const link = readLink(pressed);
    const linkWorkspace = resolveLinkMenuWorkspace(environment, httpsOnly);
    const describeUrl = (url: string): LinkMenuSubject | null => {
      const classified = classifyLink(url);
      if (classified.kind === "block") return null;
      return {
        kind: "link",
        linkKind: classified.kind,
        url: classified.url,
        workspace: linkWorkspace,
      };
    };
    if (link.kind === "web") return describeUrl(link.url);
    if (link.kind !== "source") return null;
    const inspection = actions.inspect(link.source);
    if (inspection?.kind === "url") return describeUrl(inspection.url);
    if (!inspection || !linkWorkspace) return null;
    return { kind: "path", source: link.source, inspection, workspace: linkWorkspace };
  });
  const describeHover = useStableEvent((hovered: LinkPressEvent): LinkHoverSubject | null => {
    const link = readLink(hovered);
    if (link.kind === "web") {
      const isForgeShorthand =
        hovered.sourceType === "text" && Boolean(activeForgeShorthand?.resolve(hovered.url));
      return isForgeShorthand ? { kind: "forge", url: link.url } : { kind: "web", url: link.url };
    }
    if (link.kind === "source") return { kind: "source", source: link.source };
    return null;
  });
  const isCompactLayout = useIsCompactFormFactor();
  const imageMenu = useImageContextMenu("markdown-image-menu");
  const handleImageContextMenu = useStableEvent(({ url, pageX, pageY }: ImageContextMenuEvent) => {
    if (url === PENDING_MARKDOWN_IMAGE) return;
    imageMenu.open({ uri: url, pageX, pageY, suggestedFileName: imageSources[url] });
  });
  const textStyle = useMatcherStyle(
    pickMarkdownStyle({ compact, muted, isCompactLayout }),
    activeMatchers,
    builtInLinkPattern,
  );
  const segments = useCodeFenceSegments({ markdown, streaming, messagePhase });
  return (
    <LinkModeContext.Provider value={linkMode}>
      <CodeFenceDocument markdown={markdown} streaming={streaming} messagePhase={messagePhase}>
        <LinkMenu describeLink={describeLink}>
          <LinkHover markdown={markdown} describeHover={describeHover}>
            <MarkdownBlockStack imageSources={imageSources}>
              {segments.map((segment) =>
                segment.kind === "fence" ? (
                  <Fragment key={segment.key}>{segment.element}</Fragment>
                ) : (
                  <MarkdownText
                    key={segment.key}
                    markdown={segment.source}
                    uniProps={textStyle}
                    flavor="github"
                    selectable={selectable}
                    md4cFlags={softBreaks === "join" ? JOINED_SOFT_BREAKS_MD4C_FLAGS : MD4C_FLAGS}
                    linkRecognition={linkRecognition}
                    enableTaskListItemToggle={false}
                    enableLinkPreview={false}
                    enableBlockContextMenu={false}
                    contextMenuItems={contextMenuItems}
                    // JS reveal owns pacing; native fade animation is a separate experiment.
                    streamingAnimation={false}
                    onLinkPress={pressLink}
                    onImagePress={onImagePress}
                    onImageContextMenu={
                      supportsImageContextMenu ? handleImageContextMenu : undefined
                    }
                    renderers={isWeb ? WEB_RENDERERS : undefined}
                  />
                ),
              )}
            </MarkdownBlockStack>
          </LinkHover>
          {imageMenu.menu}
        </LinkMenu>
      </CodeFenceDocument>
    </LinkModeContext.Provider>
  );
}

function MarkdownPartWithImages({
  prepared,
  destinations,
  imageContext,
  imageOccurrence,
  ephemeralOccurrence,
  ...bodyProps
}: Omit<MarkdownPartBodyProps, "source" | "onImagePress"> & {
  prepared: PreparedMarkdownSource;
  destinations: MarkdownDestinations;
  imageContext: MarkdownImageContext;
  imageOccurrence: string;
  ephemeralOccurrence?: boolean;
}) {
  const source = useResolvedMarkdownImages(
    prepared,
    resolveHostImageContext(destinations, imageContext, bodyProps.environment),
    destinations,
    imageOccurrence,
    { ephemeral: ephemeralOccurrence },
  );
  const [image, setImage] = useState<ImageLightboxSource | null>(null);
  const pressImage = useStableEvent(({ url }: { url: string }) => {
    if (url !== PENDING_MARKDOWN_IMAGE) {
      setImage({
        type: "uri",
        uri: url,
        suggestedFileName: source.imageSources[url],
      });
    }
  });
  const closeImage = useStableEvent(() => setImage(null));
  return (
    <>
      <MarkdownPartBody {...bodyProps} source={source} onImagePress={pressImage} />
      {image ? <AttachmentLightbox source={image} onClose={closeImage} /> : null}
    </>
  );
}

const MarkdownPart = memo(function MarkdownPart({
  text,
  compact = false,
  muted = false,
  selectable = true,
  streaming = false,
  messagePhase,
  preStabilized = false,
  agentCommands: _agentCommands,
  destinations = "host",
  forgeShorthand = true,
  softBreaks = "break",
  contextMenuItems,
  matchers,
  revealedText,
  commandHints = null,
  occurrenceKey: _occurrenceKey,
  holdsFence,
  imageOccurrence,
  ephemeralOccurrence,
  ...imageContext
}: MarkdownPartProps & { commandHints?: CommandHints | null }) {
  const httpsOnly = destinations === "https";
  const environment = useAssistantFileLinkEnvironment();
  const workspaceForgeShorthand = useForgeShorthand();
  const activeForgeShorthand = forgeShorthand ? workspaceForgeShorthand : null;
  const serverId = imageContext.serverId ?? environment.serverId;
  const activeMatchers = useActiveMatchers(matchers, serverId);
  const stabilizerRef = useRef<ReturnType<typeof createStreamingMarkdownStabilizer> | null>(null);
  const stabilizedText = useMemo(() => {
    if (!streaming || preStabilized) return text;
    return (stabilizerRef.current ??= createStreamingMarkdownStabilizer()).stabilize(text);
  }, [streaming, preStabilized, text]);
  const workspaceRoot = resolveHostMarkdownWorkspaceRoot(destinations, imageContext, environment);
  const prepared = usePreparedMarkdownSource(
    stabilizedText,
    workspaceRoot,
    {
      commandNames: commandHints?.names,
      forgeReferencePattern: activeForgeShorthand?.pattern,
      destinations,
      matcherPatterns: activeMatchers?.patterns,
    },
    { streaming },
  );
  const imageFreeSource = useMemo(
    () =>
      prepared.images.length === 0 && !holdsFence
        ? finalizeImageFreeMarkdownSource(prepared)
        : null,
    [prepared, holdsFence],
  );
  if (imageFreeSource) {
    return (
      <MarkdownPartBody
        source={imageFreeSource}
        text={text}
        compact={compact}
        muted={muted}
        selectable={selectable}
        streaming={streaming}
        messagePhase={messagePhase}
        httpsOnly={httpsOnly}
        softBreaks={softBreaks}
        contextMenuItems={contextMenuItems}
        revealedText={revealedText}
        commandHints={commandHints}
        activeForgeShorthand={activeForgeShorthand}
        activeMatchers={activeMatchers}
        environment={environment}
      />
    );
  }
  return (
    <MarkdownPartWithImages
      prepared={prepared}
      destinations={destinations}
      imageContext={imageContext}
      imageOccurrence={imageOccurrence}
      ephemeralOccurrence={ephemeralOccurrence}
      text={text}
      compact={compact}
      muted={muted}
      selectable={selectable}
      streaming={streaming}
      messagePhase={messagePhase}
      httpsOnly={httpsOnly}
      softBreaks={softBreaks}
      contextMenuItems={contextMenuItems}
      revealedText={revealedText}
      commandHints={commandHints}
      activeForgeShorthand={activeForgeShorthand}
      activeMatchers={activeMatchers}
      environment={environment}
    />
  );
});
