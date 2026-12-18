import {
  createContext,
  use,
  useCallback,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
} from "react";
import * as Clipboard from "expo-clipboard";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { useAgentCommandHints } from "@/agent-commands";
import { createElementClipboardContent } from "@/assistant-selection-copy/content.web";
import {
  markdownCopyImageAttributes,
  TRAILING_CODE_LINE_BREAKS,
} from "@/assistant-selection-copy/markup";
import { AttachmentLightbox, type ImageLightboxSource } from "@/components/attachment-lightbox";
import { fenceLanguageToExtension } from "@/components/highlighted-code-block";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import { useStableEvent } from "@/hooks/use-stable-event";
import {
  MarkdownEditor,
  type MarkdownBlockCorner,
  type MarkdownCodeSpan,
  type MarkdownEditorProps,
  type MarkdownImage,
  type MarkdownPoint,
} from "@/rich-text";
import { MARKDOWN_BLOCK_GAP } from "@/styles/density";
import type { Theme } from "@/styles/theme";
import { tokenizeToLines, useHighlightEngine } from "@/utils/highlight-cache";
import { writeClipboardContent } from "@/utils/rich-clipboard";
import { getDefaultMarkdownClipboardEnvironment } from "@/utils/rich-clipboard-default-environment";
import { BlockCopyButton } from "./block-copy-button";
import type { EditableMarkdownProps } from "./editable";
import { useMarkdownImages, type MarkdownImageContext } from "./images";
import { LinkMenu, useOpenLinkMenu } from "./link-menu";
import { resolveWebAnchorHref, useMarkdownLinks, type MarkdownLinks } from "./links";
import { markdownLinkSource, PENDING_MARKDOWN_IMAGE } from "./source";
import { useMarkdownOccurrenceContext } from "./occurrence-context";
import { createMarkdownEditorAppearance } from "./styles";

// A file's Markdown, editable where the editor can keep every byte it does not touch. It draws
// and behaves like the read-only renderer: the same appearance, images, links, link menu, copy
// controls and code colors.

const ThemedMarkdownEditor = withUnistyles(MarkdownEditor);

type CodeHighlighter = NonNullable<MarkdownEditorProps["highlightCode"]>;

function noCodeSpans(): MarkdownCodeSpan[] {
  return [];
}

interface CreateCodeHighlighterInput {
  theme: Theme;
  /** Whether the syntax highlighter has loaded. It loads on first use, after the editor may show. */
  isHighlighterReady: boolean;
}

/** Colors code as the read-only code block does, with the theme's syntax colors. */
function createCodeHighlighter({
  theme,
  isHighlighterReady,
}: CreateCodeHighlighterInput): CodeHighlighter {
  if (!isHighlighterReady) return noCodeSpans;
  return (code, language) => {
    const lines = tokenizeToLines(code, fenceLanguageToExtension(language));
    if (!lines) return [];
    const spans: MarkdownCodeSpan[] = [];
    let offset = 0;
    for (const [index, tokens] of lines.entries()) {
      if (index > 0) offset += 1;
      for (const token of tokens) {
        const end = offset + token.text.length;
        if (token.style)
          spans.push({ from: offset, to: end, color: theme.colors.syntax[token.style] });
        offset = end;
      }
    }
    return spans;
  };
}

interface ThemedEditorProps {
  appearance: MarkdownEditorProps["appearance"];
  highlightCode: CodeHighlighter;
}

interface ThemedEditorInput {
  compactLayout: boolean;
  isHighlighterReady: boolean;
}

function themedEditor({ compactLayout, isHighlighterReady }: ThemedEditorInput) {
  const blockGap = compactLayout ? MARKDOWN_BLOCK_GAP.compact : MARKDOWN_BLOCK_GAP.wide;
  // One highlighter per theme, so the editor colors its code again only when the theme changes or
  // the highlighter loads.
  const highlighters = new WeakMap<Theme, CodeHighlighter>();
  return (theme: Theme): ThemedEditorProps => {
    let highlightCode = highlighters.get(theme);
    if (!highlightCode) {
      highlightCode = createCodeHighlighter({ theme, isHighlighterReady });
      highlighters.set(theme, highlightCode);
    }
    return {
      appearance: createMarkdownEditorAppearance(theme, { blockGap, compactLayout }),
      highlightCode,
    };
  };
}

interface EditorImages {
  context: MarkdownImageContext;
  /**
   * The editor's images are an occurrence of their own. The read-only preview it replaces releases
   * its images as it unmounts, and their URLs end with it.
   */
  occurrence: string | undefined;
  /** Shows an image full size, as pressing an image in the read-only preview does. */
  open(uri: string): void;
}

const ImagesContext = createContext<EditorImages>({
  context: {},
  occurrence: undefined,
  open: () => {},
});

// The read-only preview's image sizes: a block image fits a 320px box, an inline image is as
// tall as its line.
const BLOCK_IMAGE: CSSProperties = {
  display: "block",
  width: "100%",
  maxWidth: "100%",
  height: 320,
  objectFit: "contain",
  borderRadius: 8,
};
const INLINE_IMAGE: CSSProperties = {
  display: "inline",
  width: "auto",
  maxWidth: "100%",
  height: "1lh",
  verticalAlign: "middle",
};

/** One image of the document, read from the host the way the read-only preview reads it. */
function EditorImage({ image }: { image: MarkdownImage }): ReactElement {
  const images = use(ImagesContext);
  const load = useMarkdownImages({
    sources: [image.src],
    context: images.context,
    occurrence: images.occurrence,
  }).get(image.src);
  const style = image.inline ? INLINE_IMAGE : BLOCK_IMAGE;
  // A mouse click places the caret, as on a link; Ctrl or Cmd and a click opens the image. A finger
  // or pen has neither key, so a tap opens it, as in the read-only preview. The pointer that pressed
  // decides, since one screen can take both.
  const pressedWith = useRef<string>("mouse");
  const notePointer = useStableEvent((event: PointerEvent<HTMLImageElement>) => {
    pressedWith.current = event.pointerType;
  });
  const open = useStableEvent((event: MouseEvent<HTMLImageElement>) => {
    const hasModifier = event.metaKey || event.ctrlKey;
    const isPlainMouseClick = pressedWith.current === "mouse" && !hasModifier;
    if (isPlainMouseClick) return;
    if (!load?.uri || event.currentTarget.closest("a")) return;
    event.preventDefault();
    images.open(load.uri);
  });
  // A copied quote names the image by its path in the file, not the URL it is drawn from.
  const copied = markdownCopyImageAttributes({ source: image.src, alt: image.alt });
  if (load?.status === "pending") {
    return <img src={PENDING_MARKDOWN_IMAGE} alt={image.alt} style={style} {...copied} />;
  }
  if (load?.status !== "ready" || !load.uri) return <span {...copied}>{image.alt}</span>;
  return (
    <img
      src={load.uri}
      alt={image.alt}
      title={image.title ?? undefined}
      style={style}
      onPointerDown={notePointer}
      onClick={open}
      {...copied}
    />
  );
}

function renderImage(image: MarkdownImage): ReactElement {
  return <EditorImage image={image} />;
}

/** A link draws the `href` the read-only preview draws, so the browser follows only what it would. */
function linkAttributes(destination: string): Record<string, string> {
  const href = resolveWebAnchorHref(destination);
  if (href === undefined) return {};
  return { href };
}

/** The editor's images are an occurrence of their own beside the read-only preview's. */
function editorOccurrence(occurrenceKey: string | undefined): string | undefined {
  if (occurrenceKey === undefined) return undefined;
  return `${occurrenceKey}:editor`;
}

/** The copy control of a code block or a quote, as the read-only preview shows it. */
function BlockCorner({ corner }: { corner: MarkdownBlockCorner }): ReactElement {
  const { t } = useTranslation();
  const revealsWithoutHover = useRevealsWithoutHover();
  const compact = useIsCompactFormFactor();
  const { kind, content } = corner;
  const copy = useCallback(async () => {
    const body = content();
    if (!body) return false;
    if (kind === "code") {
      // A fence body ends in line breaks; pasting them into a terminal runs the last line.
      const code = (body.textContent ?? "").replace(TRAILING_CODE_LINE_BREAKS, "");
      if (!code) return false;
      return Clipboard.setStringAsync(code);
    }
    const quote = createElementClipboardContent(body);
    if (!quote) return false;
    return writeClipboardContent(quote, getDefaultMarkdownClipboardEnvironment());
  }, [content, kind]);
  if (kind === "code") {
    return (
      <BlockCopyButton
        onCopy={copy}
        visible={corner.hovered || revealsWithoutHover}
        label={t("message.actions.copyCode")}
      />
    );
  }
  return (
    <BlockCopyButton
      onCopy={copy}
      visible={corner.hovered || compact}
      label={t("message.actions.copyQuote")}
    />
  );
}

function renderBlockCorner(corner: MarkdownBlockCorner): ReactElement {
  return <BlockCorner corner={corner} />;
}

export function EditableMarkdown(props: EditableMarkdownProps): ReactElement {
  const commandHints = useAgentCommandHints();
  const links = useMarkdownLinks({
    httpsOnly: false,
    streaming: false,
    forgeShorthand: true,
    commandHints,
    linkSource: markdownLinkSource,
  });
  return (
    <LinkMenu describeLink={links.describe}>
      <EditableMarkdownBody {...props} openLink={links.press} />
    </LinkMenu>
  );
}

function EditableMarkdownBody({
  text,
  edit,
  readOnly,
  filePath,
  workspaceRoot,
  client,
  serverId,
  openLink,
}: EditableMarkdownProps & { openLink: MarkdownLinks["press"] }): ReactElement {
  const compactLayout = useIsCompactFormFactor();
  const isHighlighterReady = useHighlightEngine() !== null;
  const themed = useMemo(
    () => themedEditor({ compactLayout, isHighlighterReady }),
    [compactLayout, isHighlighterReady],
  );
  const openLinkMenu = useOpenLinkMenu();
  const [lightbox, setLightbox] = useState<ImageLightboxSource | null>(null);
  const handleOpenLink = useStableEvent((href: string) => {
    openLink({ url: href, sourceType: "markdown" });
  });
  const handleLinkContextMenu = useStableEvent(
    (href: string, point: MarkdownPoint) =>
      openLinkMenu?.({ url: href, sourceType: "markdown" }, point) ?? false,
  );
  const { occurrenceKey } = useMarkdownOccurrenceContext();
  const openImage = useStableEvent((uri: string) => setLightbox({ type: "uri", uri }));
  const closeImage = useStableEvent(() => setLightbox(null));
  const images = useMemo<EditorImages>(
    () => ({
      context: { filePath, workspaceRoot, client: client ?? undefined, serverId },
      occurrence: editorOccurrence(occurrenceKey),
      open: openImage,
    }),
    [client, filePath, occurrenceKey, openImage, serverId, workspaceRoot],
  );
  return (
    <ImagesContext value={images}>
      <ThemedMarkdownEditor
        value={text}
        lineSeparator={edit.lineSeparator}
        onChange={edit.onChange}
        onSave={edit.onSave}
        onReadOnlyChange={edit.onReadOnlyChange}
        placeholder={readOnly}
        fallback={readOnly}
        renderImage={renderImage}
        renderBlockCorner={renderBlockCorner}
        linkAttributes={linkAttributes}
        onOpenLink={handleOpenLink}
        onLinkContextMenu={handleLinkContextMenu}
        testID="markdown-editor"
        uniProps={themed}
      />
      {lightbox !== null && <AttachmentLightbox source={lightbox} onClose={closeImage} />}
    </ImagesContext>
  );
}
