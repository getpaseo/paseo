import { memo, useId, useMemo, useRef, useState, type ComponentProps } from "react";
import { useTranslation } from "react-i18next";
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
import { parsePaseoDeepLink, type PaseoDeepLink } from "@getpaseo/protocol/deep-link";
import { parseInternalLink } from "@getpaseo/protocol/internal-link";
import { classifyLink } from "@getpaseo/protocol/link-classification";
import { pluginOverviewUrl } from "@getpaseo/protocol/plugin-overview";
import { openExternalUrl } from "@/utils/open-external-url";
import { openPaseoDeepLink } from "@/utils/paseo-deep-link";
import { useOptionalToast } from "@/contexts/toast-context";
import { AttachmentLightbox, type ImageLightboxSource } from "@/components/attachment-lightbox";
import type { Theme } from "@/styles/theme";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { MARKDOWN_BLOCK_GAP } from "@/styles/density";
import { MarkdownBlockStack } from "./block-stack";
import { LinkMenu, useLinkMenuLongPress, type LinkMenuSubject } from "./link-menu";
import { WEB_RENDERERS } from "./renderers";
import { createMarkdownStyles } from "./styles";
import { isPaseoSchemeUrl, PENDING_MARKDOWN_IMAGE, type MarkdownDestinations } from "./source";
import { MarkdownPaseoLinksContext } from "./paseo-links-context";
import {
  createStreamingMarkdownSplitter,
  createStreamingMarkdownStabilizer,
  PENDING_MARKDOWN_LINK,
} from "./streaming";
import { MarkdownStreamingContext } from "./streaming-context";
import { useMarkdownSource, type MarkdownImageContext } from "./images";
import { useMarkdownOccurrenceContext } from "./occurrence-context";

import { MermaidFence, splitMermaidFences } from "./fence/mermaid";

export type { MarkdownDestinations };
export type MarkdownSoftBreaks = "break" | "join";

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
  /** Allow `paseo://` deep links on trusted in-app surfaces. Defaults to `false`. */
  allowPaseoLinks?: boolean;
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
  const imageOccurrence = props.occurrenceKey ?? occurrenceContext.occurrenceKey ?? ownOccurrence;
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
          />
        );
      })}
      {stableTail.trim().length > 0 ? (
        <Part
          key="tail"
          {...props}
          text={stableTail}
          streaming
          preStabilized
          imageOccurrence={imageOccurrence}
        />
      ) : null}
    </MarkdownBlockStack>
  );
});

interface MarkdownPartProps extends MarkdownRendererProps {
  preStabilized?: boolean;
  /** Identity of the message's image acquisitions, shared by its parts. */
  imageOccurrence: string;
}

const CommandMarkdownPart = memo(function CommandMarkdownPart(props: MarkdownPartProps) {
  const commandHints = useAgentCommandHints();
  return <MarkdownPart {...props} commandHints={commandHints} />;
});

type ReadMarkdownLink =
  | { kind: "web"; url: string }
  | { kind: "paseo"; link: PaseoDeepLink; url: string }
  | { kind: "command"; command: string }
  | { kind: "source"; source: AssistantFileLinkSource }
  | { kind: "inert" };

/**
 * Fail-closed classification for `paseo:` scheme URLs pressed inside Markdown.
 * Returns `{ kind: "inert" }` when `paseo://` links are disallowed or when the URL is
 * control-character-smuggled / unroutable; `{ kind: "paseo", ... }` for valid tab deep links;
 * or `null` to let non-`paseo:` URLs and other valid internal routes proceed normally.
 */
export function resolveMarkdownPaseoUrl(
  url: string,
  canOpenPaseoLinks: boolean,
): { kind: "paseo"; link: PaseoDeepLink; url: string } | { kind: "inert" } | null {
  if (!isPaseoSchemeUrl(url)) {
    return null;
  }
  if (!canOpenPaseoLinks) {
    return { kind: "inert" };
  }
  const deepLink = parsePaseoDeepLink(url);
  if (deepLink) {
    return { kind: "paseo", link: deepLink, url };
  }
  return parseInternalLink(url) ? null : { kind: "inert" };
}

/** The text view, with the long press its menu needs on native. */
function MarkdownText(props: ComponentProps<typeof ThemedMarkdown> & { markdown: string }) {
  const longPress = useLinkMenuLongPress(props.markdown);
  return <ThemedMarkdown {...props} {...longPress} />;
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
    (environmentMatchesHost && environment.client?.readFile
      ? { readFile: environment.client.readFile.bind(environment.client) }
      : undefined);
  return {
    workspaceRoot: environmentMatchesHost ? environment.workspaceRoot : undefined,
    serverId: environment.serverId,
    ...imageContext,
    client,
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
  allowPaseoLinks = false,
  forgeShorthand = true,
  softBreaks = "break",
  commandHints = null,
  occurrenceKey: _occurrenceKey,
  imageOccurrence,
  ...imageContext
}: MarkdownPartProps & { commandHints?: CommandHints | null }) {
  const httpsOnly = destinations === "https";
  const canOpenPaseoLinks = !httpsOnly && allowPaseoLinks;
  const environment = useAssistantFileLinkEnvironment();
  const actions = useAssistantFileLinkActions();
  const workspaceForgeShorthand = useForgeShorthand();
  const activeForgeShorthand = forgeShorthand ? workspaceForgeShorthand : null;
  const stabilizerRef = useRef<ReturnType<typeof createStreamingMarkdownStabilizer> | null>(null);
  const stabilizedText = useMemo(() => {
    if (!streaming || preStabilized) return text;
    return (stabilizerRef.current ??= createStreamingMarkdownStabilizer()).stabilize(text);
  }, [streaming, preStabilized, text]);
  const { markdown, imageSources, linkRecognition, linkSource } = useMarkdownSource(
    stabilizedText,
    resolveHostImageContext(destinations, imageContext, environment),
    {
      commandNames: commandHints?.names,
      forgeReferencePattern: activeForgeShorthand?.pattern,
      destinations,
      allowPaseoLinks: canOpenPaseoLinks,
    },
    imageOccurrence,
  );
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
    if (httpsOnly) {
      // The parser still autolinks bare http, www and email text; only https links open.
      const safe = pluginOverviewUrl(url);
      return safe ? { kind: "web", url: safe } : { kind: "inert" };
    }
    const paseoResult = resolveMarkdownPaseoUrl(url, canOpenPaseoLinks);
    if (paseoResult) {
      return paseoResult;
    }
    return { kind: "source", source: linkSource(url, sourceType) };
  });
  const pressLink = useStableEvent((event: LinkPressEvent) => {
    const link = readLink(event);
    if (link.kind === "paseo") {
      openPaseoDeepLink(link.link, { toast });
    } else if (link.kind === "web") {
      void openExternalUrl(link.url).catch((error) => {
        console.warn("[MarkdownRenderer] Failed to open external URL", error);
        toast?.error(t("workspace.linkActions.openFailed"));
      });
    } else if (link.kind === "command") {
      commandHints?.insert(link.command);
    } else if (link.kind === "source") {
      actions.open(link.source, "preferred");
    }
  });
  const describeLink = useStableEvent((pressed: LinkPressEvent): LinkMenuSubject | null => {
    const link = readLink(pressed);
    const { serverId, workspaceId, workspaceRoot } = environment;
    const workspace =
      !httpsOnly && serverId && workspaceRoot ? { serverId, workspaceId, workspaceRoot } : null;
    const describeUrl = (url: string): LinkMenuSubject | null => {
      const classified = classifyLink(url);
      if (classified.kind === "block") return null;
      return { kind: "link", linkKind: classified.kind, url: classified.url, workspace };
    };
    if (link.kind === "paseo") return describeUrl(link.url);
    if (link.kind === "web") return describeUrl(link.url);
    if (link.kind !== "source") return null;
    const inspection = actions.inspect(link.source);
    if (inspection?.kind === "url") return describeUrl(inspection.url);
    if (!inspection || !workspace) return null;
    return { kind: "path", source: link.source, inspection, workspace };
  });
  const pressImage = useStableEvent(({ url }: { url: string }) => {
    if (url !== PENDING_MARKDOWN_IMAGE) setImage({ type: "uri", uri: url });
  });
  const closeImage = useStableEvent(() => setImage(null));
  const isCompactLayout = useIsCompactFormFactor();
  const segments = useMemo(
    () =>
      isWeb ? [{ kind: "markdown", id: "0", source: markdown }] : splitMermaidFences(markdown),
    [markdown],
  );
  return (
    <MarkdownStreamingContext.Provider value={streaming}>
      <MarkdownPaseoLinksContext.Provider value={canOpenPaseoLinks}>
        <LinkMenu describeLink={describeLink}>
          <MarkdownBlockStack imageSources={imageSources}>
            {segments.map((segment) =>
              segment.kind === "mermaid" ? (
                <MermaidFence key={`${segment.kind}:${segment.id}`} code={segment.source} />
              ) : (
                <MarkdownText
                  key={`${segment.kind}:${segment.id}`}
                  markdown={segment.source}
                  uniProps={pickMarkdownStyle({ compact, muted, isCompactLayout })}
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
        {image ? <AttachmentLightbox source={image} onClose={closeImage} /> : null}
      </MarkdownPaseoLinksContext.Provider>
    </MarkdownStreamingContext.Provider>
  );
});
