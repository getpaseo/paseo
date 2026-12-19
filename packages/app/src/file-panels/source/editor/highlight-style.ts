import { HighlightStyle as CodeMirrorHighlightStyle } from "@codemirror/language";
import type { HighlightStyle } from "@getpaseo/highlight/themes";
import { syntaxRoleTags } from "@getpaseo/highlight/grammars";

/** Paints each Lezer tag in the color of its Paseo role, so the editor matches the other views. */
export function createCodeMirrorHighlightStyle(colors: Record<HighlightStyle, string>) {
  return CodeMirrorHighlightStyle.define(
    syntaxRoleTags.map(({ tag, role }) => ({ tag, color: colors[role] })),
  );
}
