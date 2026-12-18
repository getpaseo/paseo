import { createContext, use, useMemo, type ReactElement } from "react";
import { withUnistyles } from "react-native-unistyles";
import { useAssistantFileLinkActions } from "@/assistant-file-links";
import { fenceLanguageToExtension } from "@/components/highlighted-code-block";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useStableEvent } from "@/hooks/use-stable-event";
import {
  MarkdownEditor,
  type MarkdownCodeSpan,
  type MarkdownEditorProps,
  type MarkdownImage,
} from "@/rich-text";
import { MARKDOWN_BLOCK_GAP } from "@/styles/density";
import type { Theme } from "@/styles/theme";
import { tokenizeToLines } from "@/utils/highlight-cache";
import type { EditableMarkdownProps } from "./editable";
import { useMarkdownSource, type MarkdownImageContext } from "./images";
import { markdownLinkSource } from "./source";
import { createMarkdownEditorAppearance } from "./styles";

// A file's Markdown, editable where the editor can keep every byte it does not touch. It draws
// like the read-only renderer: the same appearance, images, link targets and code colors.

const ThemedMarkdownEditor = withUnistyles(MarkdownEditor);

type CodeHighlighter = NonNullable<MarkdownEditorProps["highlightCode"]>;

/** Colors code as the read-only code block does, with the theme's syntax colors. */
function createCodeHighlighter(theme: Theme): CodeHighlighter {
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

// One highlighter per theme, so the editor colors its code again only when the theme changes.
const highlighters = new WeakMap<Theme, CodeHighlighter>();

function themedEditor(compactLayout: boolean) {
  const blockGap = compactLayout ? MARKDOWN_BLOCK_GAP.compact : MARKDOWN_BLOCK_GAP.wide;
  return (theme: Theme): ThemedEditorProps => {
    let highlightCode = highlighters.get(theme);
    if (!highlightCode) {
      highlightCode = createCodeHighlighter(theme);
      highlighters.set(theme, highlightCode);
    }
    return {
      appearance: createMarkdownEditorAppearance(theme, { blockGap, compactLayout }),
      highlightCode,
    };
  };
}

const compactLayoutEditor = themedEditor(true);
const wideLayoutEditor = themedEditor(false);

const ImageContext = createContext<MarkdownImageContext>({});

/** One image of the document, read from the host the way the renderer reads a document's images. */
function EditorImage({ image }: { image: MarkdownImage }): ReactElement {
  const context = use(ImageContext);
  const { imageSources } = useMarkdownSource(`![](<${image.src}>)`, context);
  const uri =
    Object.keys(imageSources)[0] ?? (/^(https?:|data:|blob:)/i.test(image.src) ? image.src : null);
  if (!uri) return <span>{image.alt}</span>;
  return <img src={uri} alt={image.alt} title={image.title ?? undefined} style={IMAGE_STYLE} />;
}

const IMAGE_STYLE = {
  maxWidth: "100%",
  maxHeight: 320,
  borderRadius: 8,
  objectFit: "contain",
  verticalAlign: "bottom",
} as const;

function renderImage(image: MarkdownImage): ReactElement {
  return <EditorImage image={image} />;
}

export function EditableMarkdown({
  text,
  edit,
  readOnly,
  filePath,
  workspaceRoot,
  client,
  serverId,
}: EditableMarkdownProps): ReactElement {
  const compactLayout = useIsCompactFormFactor();
  const actions = useAssistantFileLinkActions();
  const openLink = useStableEvent((href: string) => {
    actions.open(markdownLinkSource(href), "preferred");
  });
  const images = useMemo<MarkdownImageContext>(
    () => ({ filePath, workspaceRoot, client: client ?? undefined, serverId }),
    [client, filePath, serverId, workspaceRoot],
  );
  return (
    <ImageContext value={images}>
      <ThemedMarkdownEditor
        value={text}
        lineSeparator={edit.lineSeparator}
        onChange={edit.onChange}
        onSave={edit.onSave}
        onReadOnlyChange={edit.onReadOnlyChange}
        placeholder={readOnly}
        fallback={readOnly}
        renderImage={renderImage}
        onOpenLink={openLink}
        testID="markdown-editor"
        uniProps={compactLayout ? compactLayoutEditor : wideLayoutEditor}
      />
    </ImageContext>
  );
}
