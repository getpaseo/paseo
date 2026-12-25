# Native text selection

Keep completed assistant prose in one native text view so selection crosses paragraphs, headings and lists. The shared [Markdown renderer](markdown-renderer.md) owns that view.

## iOS double tap

Double tap prose to start with its logical paragraph or list item selected, then drag the system handles to adjust either end. Wrapped lines and authored hard breaks stay inside that initial block; neighbouring list items stay separate. The native text view remains intact, so the handles can extend beyond the initial block.

The vendored Markdown package (`packages/react-native-enriched-markdown`) expands UIKit's initial word selection. Links, images, code blocks and task checkboxes retain their own taps. This requires a rebuilt iOS client; a plugin or JavaScript update cannot add the native behavior. Plugin renderers must leave native text selection enabled.

## GPUI desktop

The Rust engine in `packages/react-native-enriched-markdown/desktop` owns selection itself, because the renderer paints each paragraph, code block and table cell as a separate run of text. `selection.rs` reads them as one document top to bottom: a position is a block and a byte offset, and a selection is two positions. `selectable={false}` turns all of it off.

- A drag follows the pointer outside the text. Above the first block it reaches the start, below the last the end, and in a gap the nearest block.
- A double click selects a word and a triple click a block; a drag after either grows by that unit.
- Copy writes plain text: a line break between blocks and a tab between table cells. List markers, table borders and the code block's language label are not text, so they are not copied.
- An inline image is one character in the selection. A selection never ends inside one, and copy writes its alt text.
- A wide table or code block scrolls sideways. The pointer is mapped through the scroll offset the view tracks, so a drag on scrolled text selects the text under it.
- A press without a drag clears the selection and still fires `onLinkPress`, `onImagePress` and the other press events. A press that turns into a drag does not.

A right click on a link does not open that menu: the view sends `onLinkContextMenu` and the app opens its link menu, also when `selectable={false}`.

The view holds the selection through `InputContext::claim_selection`, so Cmd/Ctrl+C and Cmd/Ctrl+A, the right-click Copy and Select All menu, and a click anywhere else all reach it through the renderer's hooks. Selection state lives in the engine, keyed by node tag and tied to the Markdown's content hash: a relayout keeps it, a change of text drops it.

A press on the Markdown must also take keyboard focus from a text input, or the host sends Cmd/Ctrl+C and Cmd/Ctrl+A to the input. `claim_selection` does not move focus. The view is therefore `accessible` on GPUI (`src/native/hostViewProps.gpui.ts`), which lets the host focus it without adding a tab stop, as it does a `Text`. `focusable_by_default` is not an alternative: paseo-12 reads it only when props update, and it adds a tab stop.

## Tables

On Android, a long press on text inside a table cell starts native selection within that cell, so the selection action mode copies the selected text or its Markdown. Selection stays inside the cell; the table is not one selectable run. A long press on the cell background opens the whole-table menu when `enableBlockContextMenu` is on. iOS table cells are not selectable yet (upstream #1100).

## Android inverted chat

Keep selection visibility handling in `modules/paseo-scroll`. Android's visibility
rectangles ignore list inversion. React Native decomposes Android's `scale: -1`
into rotation with positive `scaleY`, so test the composed matrix when deciding
whether those requests should move the viewport. Native tests must apply the
list's transform through React Native's view manager; assigning `scaleY` directly
misses that decomposition.

## Diagrams in lists and quotes

Selection stops at a Mermaid diagram. Native cuts fences with a [renderer](markdown-renderer.md#code-fence-renderers) into separate views because the library exposes no native block renderer override. A diagram inside a list or quote therefore appears outside that container, and its following prose starts a separate Markdown fragment.

Reopening a list marker or quote prefix on the following fragment cannot place the diagram inside the original container or continue its quote rule. Preserving the group requires a native block renderer hook or a host that owns the whole group. Keep native diagrams at the top level until that exists; nested grouping remains a known limitation.

## Leading inline images

Native image decoders do not support SVG badges, so the renderer shows their alt text. Pending images share the web placeholder: a reserved image box with a small centred image glyph; confirmed acquisition or decoding failures show alt text.

The native library classifies an image from the text preceding it. A raster image at the start of a paragraph uses block sizing even when text follows; the inline size setting only affects images the library recognizes as inline. Correcting that classification requires a native library change and new app builds. JavaScript-only updates retain that classification until native app builds include a library fix.
