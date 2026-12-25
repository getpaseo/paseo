import {
  Fragment,
  useEffect,
  memo,
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { useTranslation } from "react-i18next";
import { decodeString } from "micromark-util-decode-string";
import { EnrichedMarkdownText, type LinkPressEvent } from "react-native-enriched-markdown";
import { withUnistyles } from "react-native-unistyles";
import {
  useAssistantFileLinkActions,
  useAssistantFileLinkEnvironment,
  type AssistantFileLinkSource,
} from "@/assistant-file-links";
import { useStableEvent } from "@/hooks/use-stable-event";
import { matchCommandLink, useAgentCommandHints, type CommandHints } from "@/agent-commands";
import { useForgeShorthand } from "@/git/forge-shorthand";
import { classifyLink } from "@getpaseo/protocol/link-classification";
import { pluginOverviewUrl } from "@getpaseo/protocol/plugin-overview";
import { openExternalUrl } from "@/utils/open-external-url";
import { buildMarkdownMatcherLinkVariants, type HostMarkdownMatcher } from "@/markdown-matchers";
import type { MarkdownMatcherPattern } from "@/markdown-matchers/pattern";
import { useOptionalToast } from "@/contexts/toast-context";
import { AttachmentLightbox, type ImageLightboxSource } from "@/components/attachment-lightbox";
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
import { WEB_RENDERERS } from "./renderers";
import { createMarkdownStyles } from "./styles";
import { PENDING_MARKDOWN_IMAGE, type MarkdownDestinations } from "./source";
import {
  createStreamingMarkdownSplitter,
  createStreamingMarkdownStabilizer,
  PENDING_MARKDOWN_LINK,
} from "./streaming";
import { MarkdownStreamingContext } from "./streaming-context";
import {
  retainEphemeralMarkdownOccurrence,
  useMarkdownSource,
  type MarkdownImageContext,
} from "./images";
import { useMarkdownOccurrenceContext } from "./occurrence-context";
import { CodeFenceDocument, useCodeFenceSegments } from "./fence";
import { HostMarkdownMatchersContext } from "./host-matchers";

export type { MarkdownDestinations };
export type MarkdownSoftBreaks = "break" | "join";

/** Extra links in prose, supplied by whoever renders the Markdown. Paseo's own links win. */
export interface MarkdownMatchers {
  /** Recognized in this order. Pass a stable array. */
  readonly patterns: readonly MarkdownMatcherPattern[];
  /** What pressing `matchedText` does, or null when none of the matchers owns it. */
  pressFor(matchedText: string): (() => void | Promise<void>) | null;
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
  if (matchers) return { activeMatchers: matchers, registered: null };
  if (!surface || surface.serverId !== serverId) {
    return { activeMatchers: undefined, registered: null };
  }
  return { activeMatchers: surface.matchers, registered: surface.registered };
}

/** Null when no matcher has a `style`: the static style already draws matches as links. */
function useMatcherMarkdownStyle(
  registered: readonly HostMarkdownMatcher[] | null,
  options: Omit<Parameters<typeof matcherMarkdownStyle>[0], "registered">,
) {
  const styled = registered?.some((matcher) => matcher.style) ? registered : null;
  const { compact, muted, isCompactLayout, builtInLinkPattern } = options;
  return useMemo(
    () =>
      styled &&
      matcherMarkdownStyle({
        compact,
        muted,
        isCompactLayout,
        registered: styled,
        builtInLinkPattern,
      }),
    [styled, compact, muted, isCompactLayout, builtInLinkPattern],
  );
}

/** The static style, with the link variants replaced by ones that draw each matcher's style. */
function matcherMarkdownStyle({
  compact,
  muted,
  isCompactLayout,
  registered,
  builtInLinkPattern,
}: {
  compact: boolean;
  muted: boolean;
  isCompactLayout: boolean;
  registered: readonly HostMarkdownMatcher[];
  builtInLinkPattern: string;
}) {
  const options = {
    compact,
    muted: compact && muted,
    blockGap: isCompactLayout ? MARKDOWN_BLOCK_GAP.compact : MARKDOWN_BLOCK_GAP.wide,
  };
  const base = markdownStyle(options);
  return (theme: Theme) => {
    const styles = base(theme);
    const linkVariants = buildMarkdownMatcherLinkVariants(registered, {
      theme,
      muted: options.muted,
      builtInLinkPattern,
    });
    return { ...styles, markdownStyle: { ...styles.markdownStyle, linkVariants } };
  };
}

export interface MarkdownRendererProps extends MarkdownImageContext {
  text: string;
  compact?: boolean;
  /** Muted text colour. Compact surfaces only. */
  muted?: boolean;
  selectable?: boolean;
  streaming?: boolean;
  agentCommands?: boolean;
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
  const [split] = useState(createStreamingMarkdownSplitter);
  const [stabilizeTail] = useState(() => createStreamingMarkdownStabilizer().stabilize);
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
  const { head, tail } = props.streaming ? split(props.text) : { head: [], tail: "" };
  // Without a head, the whole message is the first part.
  const parts =
    head.length === 0
      ? [{ text: props.text, streaming: props.streaming }]
      : head.map((text) => ({ text, streaming: false }));
  const stableTail = head.length === 0 ? "" : stabilizeTail(tail);
  // The first part stays mounted from the first streamed frame to the completed message, so
  // completion and every boundary move re-render it instead of replacing it. That needs the same
  // children shape in every render: the parts, then the tail slot. Sealed head parts keep their
  // text, so they do not render again. A part is keyed by where it starts in the message, which
  // never changes while it streams.
  let partStart = 0;
  return (
    <MarkdownBlockStack>
      {parts.map((part) => {
        const start = partStart;
        partStart += part.text.length;
        return (
          <Part
            key={start}
            {...props}
            text={part.text}
            streaming={part.streaming}
            imageOccurrence={imageOccurrence}
            ephemeralOccurrence={isEphemeral}
          />
        );
      })}
      {stableTail.trim().length > 0 ? (
        <Part
          key="tail"
          {...props}
          text={stableTail}
          revealedText={props.text}
          streaming
          preStabilized
          imageOccurrence={imageOccurrence}
          ephemeralOccurrence={isEphemeral}
        />
      ) : null}
    </MarkdownBlockStack>
  );
});

interface MarkdownPartProps extends MarkdownRendererProps {
  preStabilized?: boolean;
  /** The message as it has arrived, for a part whose `text` was stabilized. */
  revealedText?: string;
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
  | { kind: "source"; source: AssistantFileLinkSource }
  | { kind: "matcher"; press: () => void }
  | { kind: "inert" };

/** The text view, with the link menu's native gestures. */
function MarkdownText(props: ComponentProps<typeof ThemedMarkdown> & { markdown: string }) {
  const linkMenuGestures = useLinkMenuLongPress(props.markdown);
  return <ThemedMarkdown {...props} {...linkMenuGestures} />;
}

function resolveHostImageContext(
  destinations: MarkdownDestinations,
  imageContext: MarkdownImageContext,
  environment: ReturnType<typeof useAssistantFileLinkEnvironment>,
): MarkdownImageContext {
  if (destinations === "https") return {};
  const environmentMatchesHost =
    !imageContext.serverId || imageContext.serverId === environment.serverId;
  const client =
    imageContext.client ??
    (environmentMatchesHost && environment.client?.readFileConditional
      ? {
          readFileConditional: environment.client.readFileConditional.bind(environment.client),
        }
      : undefined);
  return {
    workspaceRoot: environmentMatchesHost ? environment.workspaceRoot : undefined,
    serverId: environment.serverId,
    ...imageContext,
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

const MarkdownPart = memo(function MarkdownPart({
  text,
  compact = false,
  muted = false,
  selectable = true,
  streaming = false,
  preStabilized = false,
  agentCommands: _agentCommands,
  destinations = "host",
  forgeShorthand = true,
  softBreaks = "break",
  matchers,
  revealedText,
  commandHints = null,
  occurrenceKey: _occurrenceKey,
  imageOccurrence,
  ephemeralOccurrence,
  ...imageContext
}: MarkdownPartProps & { commandHints?: CommandHints | null }) {
  const httpsOnly = destinations === "https";
  const environment = useAssistantFileLinkEnvironment();
  const actions = useAssistantFileLinkActions();
  const workspaceForgeShorthand = useForgeShorthand();
  const activeForgeShorthand = forgeShorthand ? workspaceForgeShorthand : null;
  const serverId = imageContext.serverId ?? environment.serverId;
  const { activeMatchers, registered } = useActiveMatchers(matchers, serverId);
  const stabilizerRef = useRef<ReturnType<typeof createStreamingMarkdownStabilizer> | null>(null);
  const stabilizedText = useMemo(() => {
    if (!streaming || preStabilized) return text;
    return (stabilizerRef.current ??= createStreamingMarkdownStabilizer()).stabilize(text);
  }, [streaming, preStabilized, text]);
  const source = useMarkdownSource(
    stabilizedText,
    resolveHostImageContext(destinations, imageContext, environment),
    {
      commandNames: commandHints?.names,
      forgeReferencePattern: activeForgeShorthand?.pattern,
      destinations,
      matcherPatterns: activeMatchers?.patterns,
    },
    imageOccurrence,
    { ephemeral: ephemeralOccurrence, streaming },
  );
  const { markdown, imageSources, linkRecognition, linkSource, isBuiltInLink } = source;
  const { builtInLinkPattern } = source;
  const { t } = useTranslation();
  const toast = useOptionalToast();
  const [image, setImage] = useState<ImageLightboxSource | null>(null);
  // What a link is, for pressing it and for its menu alike.
  const readLink = useStableEvent(({ url, sourceType }: LinkPressEvent): ReadMarkdownLink => {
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
      // A match at the end of a live reply may still be arriving: `ENG-4`, then `ENG-412`.
      // `url` is the rendered text, so compare it with the source's escapes and references decoded.
      if (streaming && decodeString(revealedText ?? text).endsWith(url)) return { kind: "inert" };
      return { kind: "matcher", press: matcherPress };
    }
    if (httpsOnly) {
      // The parser still autolinks bare http, www and email text; only https links open.
      const safe = pluginOverviewUrl(url);
      return safe ? { kind: "web", url: safe } : { kind: "inert" };
    }
    return { kind: "source", source: linkSource(url, sourceType) };
  });
  const pressLink = useStableEvent((event: LinkPressEvent) => {
    const link = readLink(event);
    if (link.kind === "web") {
      void openExternalUrl(link.url).catch((error) => {
        console.warn("[MarkdownRenderer] Failed to open external URL", error);
        toast?.error(t("workspace.linkActions.openFailed"));
      });
    } else if (link.kind === "command") {
      commandHints?.insert(link.command);
    } else if (link.kind === "source") {
      actions.open(link.source, "preferred");
    } else if (link.kind === "matcher") {
      // Pressed synchronously, so the matcher can still open a browser tab.
      void (async () => link.press())().catch((error) => {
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
  const pressImage = useStableEvent(({ url }: { url: string }) => {
    if (url !== PENDING_MARKDOWN_IMAGE) setImage({ type: "uri", uri: url });
  });
  const closeImage = useStableEvent(() => setImage(null));
  const isCompactLayout = useIsCompactFormFactor();
  const matcherStyle = useMatcherMarkdownStyle(registered, {
    compact,
    muted,
    isCompactLayout,
    builtInLinkPattern,
  });
  const segments = useCodeFenceSegments(markdown, streaming);
  return (
    <MarkdownStreamingContext.Provider value={streaming}>
      <CodeFenceDocument markdown={markdown} streaming={streaming}>
        <LinkMenu describeLink={describeLink}>
          <MarkdownBlockStack imageSources={imageSources}>
            {segments.map((segment) =>
              segment.kind === "fence" ? (
                <Fragment key={segment.key}>{segment.element}</Fragment>
              ) : (
                <MarkdownText
                  key={segment.key}
                  markdown={segment.source}
                  uniProps={matcherStyle ?? pickMarkdownStyle({ compact, muted, isCompactLayout })}
                  flavor="github"
                  selectable={selectable}
                  md4cFlags={softBreaks === "join" ? JOINED_SOFT_BREAKS_MD4C_FLAGS : MD4C_FLAGS}
                  linkRecognition={linkRecognition}
                  enableTaskListItemToggle={false}
                  enableLinkPreview={false}
                  enableBlockContextMenu={false}
                  // JS reveal owns pacing; native fade animation is a separate experiment.
                  streamingAnimation={false}
                  onLinkPress={pressLink}
                  onImagePress={pressImage}
                  renderers={isWeb ? WEB_RENDERERS : undefined}
                />
              ),
            )}
          </MarkdownBlockStack>
        </LinkMenu>
      </CodeFenceDocument>
      {image ? <AttachmentLightbox source={image} onClose={closeImage} /> : null}
    </MarkdownStreamingContext.Provider>
  );
});
