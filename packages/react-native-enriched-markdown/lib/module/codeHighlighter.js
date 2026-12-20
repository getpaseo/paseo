"use strict";

import { CODE_HIGHLIGHT_ROLES } from "./codeHighlightRoles.js";

/** A colored run of the code, in UTF-16 offsets. Text between spans is plain. */

/**
 * The highlighter compiled into the app. Spans come in order and apart. Both
 * highlight methods give `null` for a language without a compiled grammar, or
 * for code over 1 MiB.
 */

// The module answers with flat `[start, end, role]` triplets. They are read as
// the caller iterates, so a long file is not turned into objects in one go.
function* spansOf(triplets) {
  for (let index = 0; index < triplets.length; index += 3) {
    const role = CODE_HIGHLIGHT_ROLES[triplets[index + 2]];
    if (role) {
      yield {
        from: triplets[index],
        to: triplets[index + 1],
        role
      };
    }
  }
}
export function createCodeHighlighter(native) {
  const read = triplets => triplets ? spansOf(triplets) : null;
  return {
    highlight: (code, language) => read(native.highlightCode(code, language)),
    highlightOffThread: (code, language) => native.highlightSource(code, language).then(read),
    isLanguageSupported: language => native.isLanguageSupported(language)
  };
}
//# sourceMappingURL=codeHighlighter.js.map