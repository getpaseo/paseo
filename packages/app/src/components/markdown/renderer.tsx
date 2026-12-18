import { useEffect, memo, useId, useMemo, useRef, useState, type ComponentProps } from "react";
import { EnrichedMarkdownText } from "react-native-enriched-markdown";
import { withUnistyles } from "react-native-unistyles";
import { useAssistantFileLinkEnvironment } from "@/assistant-file-links";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useAgentCommandHints, type CommandHints } from "@/agent-commands";
import { useForgeShorthand } from "@/git/forge-shorthand";
import { AttachmentLightbox, type ImageLightboxSource } from "@/components/attachment-lightbox";
import type { Theme } from "@/styles/theme";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { MARKDOWN_BLOCK_GAP } from "@/styles/density";
import { MarkdownBlockStack } from "./block-stack";
import { LinkMenu, useLinkMenuLongPress } from "./link-menu";
import { useMarkdownLinks } from "./links";
import { WEB_RENDERERS } from "./renderers";
import { createMarkdownStyles } from "./styles";
import { PENDING_MARKDOWN_IMAGE, type MarkdownDestinations } from "./source";
import { createStreamingMarkdownSplitter, createStreamingMarkdownStabilizer } from "./streaming";
import { MarkdownStreamingContext } from "./streaming-context";
import {
  retainEphemeralMarkdownOccurrence,
  useMarkdownSource,
  type MarkdownImageContext,
} from "./images";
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
  /** Identity of the message's image acquisitions, shared by its parts. */
  imageOccurrence: string;
  ephemeralOccurrence?: boolean;
}

const CommandMarkdownPart = memo(function CommandMarkdownPart(props: MarkdownPartProps) {
  const commandHints = useAgentCommandHints();
  return <MarkdownPart {...props} commandHints={commandHints} />;
});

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
  commandHints = null,
  occurrenceKey: _occurrenceKey,
  imageOccurrence,
  ephemeralOccurrence,
  ...imageContext
}: MarkdownPartProps & { commandHints?: CommandHints | null }) {
  const httpsOnly = destinations === "https";
  const environment = useAssistantFileLinkEnvironment();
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
    },
    imageOccurrence,
    ephemeralOccurrence ? { ephemeral: true } : undefined,
  );
  const links = useMarkdownLinks({
    httpsOnly,
    streaming,
    forgeShorthand,
    commandHints,
    linkSource,
  });
  const [image, setImage] = useState<ImageLightboxSource | null>(null);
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
      <LinkMenu describeLink={links.describe}>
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
                onLinkPress={links.press}
                onImagePress={pressImage}
                renderers={isWeb ? WEB_RENDERERS : undefined}
              />
            ),
          )}
        </MarkdownBlockStack>
      </LinkMenu>
      {image ? <AttachmentLightbox source={image} onClose={closeImage} /> : null}
    </MarkdownStreamingContext.Provider>
  );
});
