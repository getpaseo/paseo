# Automatic Markdown editing QA

Base: `66c57b1` on `main`, Paseo 0.22.4. Host: macOS arm64, Node 25.9.0, Playwright Chromium 145.0.7632.6.

The existing web prompt editor converts typed Markdown into editable bold, italic, links, headings, lists, quotes, and code. Completed syntax markers disappear from the visible text. Drafts and Send continue to use Markdown. Restored drafts, pastes, programmatic replacements, and copied selections use the same Markdown boundary.

## Automated checks

```sh
PLAYWRIGHT_BROWSERS_PATH=/private/tmp/paseo-pr-playwright npm run test:browser --workspace=@getpaseo/app -- src/rich-text/prompt/prompt-editor.web.browser.test.tsx src/rich-text/prompt/prompt-editor.tokens.web.browser.test.tsx --bail=1
```

Two existing browser suites, **85 tests passed**. [Raw output](browser-tests.log). Added coverage includes live delimiter conversion, list continuation, Markdown paste, rendered selection mapped to Markdown offsets, CDP Chinese composition and composing Enter, Undo, reset/draft switching, escaped literal punctuation, nested quotes/lists/code, literal code paste, ordinary text pasted into formatting, copying rich selections as Markdown, titled links, unsupported-source retention, and formatted file pills including quote/backslash paths.

The shared browser shortcuts now use Meta on macOS for Undo/Redo/Select All, matching the editor's Mod bindings. This fixes the existing suites' hardcoded Control shortcuts on the tested host.

```sh
npm run typecheck --workspace=@getpaseo/app
npm run lint -- <changed app files>
npm run format:files -- <changed app files>
```

Application typecheck and targeted lint/format passed. Workspace dependencies and server were built before application testing. No dependency or lockfile changes.

## Real application flow

```sh
PLAYWRIGHT_BROWSERS_PATH=/private/tmp/paseo-pr-playwright E2E_RECORD_VIDEO=1 npm run test:e2e --workspace=@getpaseo/app -- e2e/browser/composer.spec.ts --grep 'automatically formats Markdown' --workers=1
```

The existing Playwright harness runs a real isolated daemon and Metro renderer with its deterministic agent provider. Two focused flows passed. The new test types a file query containing underscores/brackets and picks its suggestion, restores a Markdown draft containing a file pill, checks rendered headings/emphasis/link/code with no visible delimiters, pastes over selected bold text, undoes the edit, changes to a 390×844 viewport, enters/exits fullscreen, sends with the original Send button, and verifies the user message contains the authored Markdown. The existing focus/paste journey also passed, including pointer/keyboard submission, rich HTML link/table paste, Undo/Redo, disconnected paste, and Copy turn. No external model request or production daemon restart.

The [wide](wide.png) and [compact](compact.png) screenshots, [interaction recording](interaction.webm), and [raw application output](application-test.log) accompany the PR. React emits an existing shorthand-flex warning from the unchanged fullscreen host style; the full workflow passes.

The shared E2E readers now serialize the rendered DOM and map its selection to source offsets. The typing profiler and desktop test helper install the same reader. The copied-table expectation accepts a space in a link destination normalized to `%20`; the link meaning is unchanged.

## Typing sample

The same isolated application flow was measured with rich Markdown disabled and enabled on the original `40f36b5` base, before synchronizing the upstream prompt-language and shared-pill refactors. It loads 60 Markdown list lines containing bold, italic, links, and file pills, then types 100 characters at 16ms cadence. A capture listener records `beforeinput` to the next animation frame.

| To next frame | Plain input | Rich Markdown |
| ------------- | ----------- | ------------- |
| p50           | 2.2ms       | 3.0ms         |
| p95           | 8.6ms       | 7.7ms         |
| p99           | 9.2ms       | 9.0ms         |
| Maximum       | 9.7ms       | 10.6ms        |

[Plain summary](typing-before.json), [rich summary](typing-after.json). One development-build run per configuration; these results do not establish an improvement. No material next-frame regression was observed in this sample. Markdown serialization and offset maps are cached by document identity.

![Plain](before.png)

![Rich](after.png)

## Coverage and boundaries

| Platform                     | Exercised                                                                  |
| ---------------------------- | -------------------------------------------------------------------------- |
| Web Chromium on macOS        | Component suites, CDP IME, isolated application flow, wide/narrow viewport |
| Electron macOS/Windows/Linux | Same web editor engine; packaged wrappers not exercised locally            |
| Native iOS/Android           | Native input implementation unchanged                                      |

Rich documents preserve Markdown meaning rather than every lexical choice: equivalent emphasis/list syntax and paragraph spacing can normalize. Images and reference-style Markdown retain source text rather than rendering an image or reference editor. Code remains literal, including embedded fences. CDP exercises Chromium composition; the real OS candidate window was not driven.
