"use strict";

import { TurboModuleRegistry } from 'react-native';

/**
 * The tree-sitter highlighter behind fenced code blocks, for JavaScript callers
 * on iOS and Android.
 *
 * Both highlight methods return flat `[start, end, role]` triplets: UTF-16
 * offsets into `code` and an index into `CODE_HIGHLIGHT_ROLES`, ascending and
 * non-overlapping. Uncolored text has no triplet. They return `null` when the
 * language has no compiled grammar or the code is over 1 MiB.
 */

export default TurboModuleRegistry.getEnforcing('NativeCodeHighlighter');
//# sourceMappingURL=NativeCodeHighlighter.js.map