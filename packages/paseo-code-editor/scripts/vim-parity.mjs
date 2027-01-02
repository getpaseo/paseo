// Differential parity test suite: runs identical Vim key sequences against
// both `crates/paseo-vim` and Paseo's real `@replit/codemirror-vim`, asserting
// equal final text, cursor offset, mode, and `:w` save count.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom");

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const vimCrateManifest = path.resolve(scriptDir, "../crates/paseo-vim/Cargo.toml");

// Setup a minimal jsdom environment once for CodeMirror 6 + @replit/codemirror-vim.
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
dom.window.requestAnimationFrame = (cb) => setTimeout(cb, 0);
dom.window.cancelAnimationFrame = (id) => clearTimeout(id);
globalThis.window = dom.window;
globalThis.Window = dom.window.Window;
globalThis.document = dom.window.document;
globalThis.Document = dom.window.Document;
globalThis.Node = dom.window.Node;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Text = dom.window.Text;
globalThis.Range = dom.window.Range;
const LINE_HEIGHT = 20;
const CHAR_WIDTH = 8;

function lineIndexForNode(node) {
  let el = node?.nodeType === 1 ? node : node?.parentElement;
  while (el && !el.classList?.contains("cm-line")) {
    el = el.parentElement;
  }
  if (!el || !el.parentElement) return 0;
  let index = 0;
  for (let prev = el.previousElementSibling; prev; prev = prev.previousElementSibling) {
    index += 1;
  }
  return index;
}

dom.window.Range.prototype.getClientRects = function getClientRects() {
  const line = lineIndexForNode(this.startContainer);
  const left = (this.startOffset ?? 0) * CHAR_WIDTH;
  const right = Math.max(left + CHAR_WIDTH, (this.endOffset ?? this.startOffset ?? 0) * CHAR_WIDTH);
  const top = line * LINE_HEIGHT;
  return [
    { top, left, bottom: top + LINE_HEIGHT, right, width: right - left, height: LINE_HEIGHT },
  ];
};
dom.window.Range.prototype.getBoundingClientRect = function getBoundingClientRect() {
  return this.getClientRects()[0];
};
const origGetBoundingClientRect = dom.window.HTMLElement.prototype.getBoundingClientRect;
dom.window.HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
  if (this.classList?.contains("cm-line")) {
    const line = lineIndexForNode(this);
    const width = Math.max(CHAR_WIDTH, (this.textContent?.length ?? 0) * CHAR_WIDTH);
    const top = line * LINE_HEIGHT;
    return { top, left: 0, bottom: top + LINE_HEIGHT, right: width, width, height: LINE_HEIGHT };
  }
  if (this.classList?.contains("cm-content")) {
    const lines = Math.max(1, this.querySelectorAll(".cm-line").length);
    const height = lines * LINE_HEIGHT;
    return { top: 0, left: 0, bottom: height, right: 800, width: 800, height };
  }
  return origGetBoundingClientRect.call(this);
};
globalThis.MutationObserver = dom.window.MutationObserver;
globalThis.KeyboardEvent = dom.window.KeyboardEvent;
globalThis.getComputedStyle = dom.window.getComputedStyle;
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame;
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame;

const { EditorState } = require("@codemirror/state");
const { EditorView } = require("@codemirror/view");
const { history } = require("@codemirror/commands");
const { vim, getCM, Vim } = require("@replit/codemirror-vim");

let activeSaveCounter = null;
Vim.defineEx("write", "w", () => {
  if (activeSaveCounter) activeSaveCounter.count += 1;
});
Vim.defineEx("wq", "wq", () => {
  if (activeSaveCounter) activeSaveCounter.count += 1;
});

function seq(str) {
  const out = [];
  for (let i = 0; i < str.length; ) {
    if (str[i] === "<") {
      const close = str.indexOf(">", i + 1);
      if (close !== -1) {
        out.push(str.slice(i, close + 1));
        i = close + 1;
        continue;
      }
    }
    out.push(str[i]);
    i += 1;
  }
  return out;
}

const CASES = [
  // Motions & counts
  { id: "motion_w", text: "hello world foo\nsecond line\n", cursor: 0, keys: seq("w") },
  { id: "motion_2w", text: "hello world foo\nsecond line\n", cursor: 0, keys: seq("2w") },
  { id: "motion_e", text: "hello world foo\nsecond line\n", cursor: 0, keys: seq("e") },
  { id: "motion_b", text: "hello world foo\nsecond line\n", cursor: 12, keys: seq("b") },
  { id: "motion_dollar", text: "hello world foo\nsecond line\n", cursor: 0, keys: seq("$") },
  { id: "motion_zero", text: "hello world foo\nsecond line\n", cursor: 14, keys: seq("0") },
  { id: "motion_caret", text: "   indented\n", cursor: 0, keys: seq("^") },
  { id: "motion_j_k", text: "hello world\nsecond line\nthird", cursor: 3, keys: seq("jk") },
  {
    id: "motion_sticky_col",
    text: "long line here\nab\nanother long one\n",
    cursor: 10,
    keys: seq("jj"),
  },
  { id: "motion_G_gg", text: "one\ntwo\nthree", cursor: 0, keys: seq("G") },
  { id: "motion_2G", text: "one\ntwo\nthree", cursor: 0, keys: seq("2G") },
  { id: "motion_gg", text: "one\ntwo\nthree", cursor: 10, keys: seq("gg") },
  { id: "motion_f_semicolon", text: "hello world foo", cursor: 0, keys: seq("fo;") },
  { id: "motion_t", text: "hello world foo", cursor: 0, keys: seq("to") },
  { id: "motion_match_pair", text: "a (b) c", cursor: 0, keys: seq("%") },

  // Operators & counts
  { id: "op_dw", text: "one two three\n", cursor: 0, keys: seq("dw") },
  { id: "op_d2w", text: "one two three\n", cursor: 0, keys: seq("d2w") },
  { id: "op_2dw", text: "one two three\n", cursor: 0, keys: seq("2dw") },
  { id: "op_de", text: "one two three\n", cursor: 4, keys: seq("de") },
  { id: "op_d_dollar", text: "one two three\n", cursor: 4, keys: seq("d$") },
  { id: "op_D", text: "one two three\n", cursor: 4, keys: seq("D") },
  { id: "op_x_3x", text: "abcdef\n", cursor: 0, keys: seq("3x") },
  { id: "op_X", text: "abcdef\n", cursor: 3, keys: seq("X") },
  { id: "op_dd_first", text: "a\nb\nc\nd", cursor: 0, keys: seq("dd") },
  { id: "op_2dd", text: "a\nb\nc\nd", cursor: 2, keys: seq("2dd") },
  { id: "op_dd_last", text: "a\nb\nc\nd", cursor: 6, keys: seq("dd") },
  { id: "op_ddp", text: "a\nb\nc\nd", cursor: 0, keys: seq("ddp") },
  { id: "op_yyp", text: "one\ntwo", cursor: 0, keys: seq("yyp") },
  { id: "op_J", text: "a\nb\nc\nd", cursor: 0, keys: seq("J") },
  { id: "op_3J", text: "a\nb\nc\nd", cursor: 0, keys: seq("3J") },
  { id: "op_indent", text: "a\nb", cursor: 0, keys: seq(">>") },
  { id: "op_outdent", text: "    a\nb", cursor: 0, keys: seq("<<") },
  { id: "op_case_gUiw", text: "hello world", cursor: 0, keys: seq("gUiw") },
  { id: "op_case_guu", text: "HELLO world", cursor: 0, keys: seq("guu") },
  { id: "op_replace_char", text: "abc", cursor: 0, keys: seq("rx") },
  { id: "op_replace_mode", text: "abcd", cursor: 1, keys: seq("RXY<Esc>") },

  // Insert & change + text objects
  { id: "insert_i_esc", text: "abc", cursor: 1, keys: seq("iXY<Esc>") },
  { id: "insert_i_ctrl_bracket", text: "abc", cursor: 1, keys: seq("iXY<C-[>") },
  { id: "insert_a_esc", text: "abc", cursor: 0, keys: seq("aZ<Esc>") },
  { id: "insert_A_esc", text: "  abc", cursor: 1, keys: seq("A!<Esc>") },
  { id: "insert_I_esc", text: "  abc", cursor: 4, keys: seq("I><Esc>") },
  { id: "insert_o_esc", text: "abc\ndef", cursor: 1, keys: seq("oX<Esc>") },
  { id: "insert_O_esc", text: "abc\ndef", cursor: 1, keys: seq("OX<Esc>") },
  { id: "textobj_ciw", text: "one two three", cursor: 4, keys: seq("ciwX<Esc>") },
  { id: "textobj_daw", text: "one two three", cursor: 4, keys: seq("daw") },
  { id: "textobj_di_quote", text: 'say "hi there" ok', cursor: 6, keys: seq('di"') },
  { id: "textobj_di_paren", text: "fn(a, b)", cursor: 4, keys: seq("di(") },
  { id: "textobj_da_paren", text: "fn(a, b)", cursor: 4, keys: seq("da(") },
  { id: "textobj_ci_paren", text: "fn(a, b)", cursor: 4, keys: seq("ci)x<Esc>") },
  { id: "change_cw", text: "one two three", cursor: 0, keys: seq("cwONE<Esc>") },
  { id: "change_C", text: "one two three", cursor: 4, keys: seq("Cend<Esc>") },

  // Dot repeat & registers
  { id: "dot_dw", text: "a b c d", cursor: 0, keys: seq("dw.") },
  { id: "dot_dd", text: "a\nb\nc\nd", cursor: 0, keys: seq("dd.") },
  { id: "register_named", text: "a\nb", cursor: 0, keys: seq('"ayyj"ap') },

  // Visual, Visual-Line, Visual-Block
  { id: "visual_char_delete", text: "hello world\nsecond\n", cursor: 0, keys: seq("vlld") },
  { id: "visual_line_delete", text: "hello world\nsecond\nthird\n", cursor: 0, keys: seq("Vjd") },
  { id: "visual_line_upper", text: "hello\nworld\nthird", cursor: 0, keys: seq("VjU") },
  { id: "visual_block_delete", text: "abcd\nefgh\nijkl\n", cursor: 1, keys: seq("<C-v>jld") },

  // Search: /, ?, n, N
  { id: "search_forward", text: "foo bar\nbaz foo\nfoo\n", cursor: 0, keys: seq("/foo<CR>") },
  { id: "search_next", text: "foo bar\nbaz foo\nfoo\n", cursor: 0, keys: seq("/foo<CR>n") },
  { id: "search_wrap", text: "foo bar\nbaz foo\nfoo\n", cursor: 0, keys: seq("/foo<CR>nn") },
  { id: "search_prev", text: "foo bar\nbaz foo\nfoo\n", cursor: 0, keys: seq("/foo<CR>N") },
  { id: "search_backward", text: "foo bar\nbaz foo\nfoo\n", cursor: 0, keys: seq("?foo<CR>") },

  // Undo & Redo
  { id: "undo_dw", text: "one two three", cursor: 0, keys: seq("dwu") },
  { id: "redo_dw", text: "one two three", cursor: 0, keys: seq("dwu<C-r>") },
  { id: "undo_dd", text: "alpha\nbeta\ngamma", cursor: 0, keys: seq("ddu") },
  { id: "redo_dd", text: "alpha\nbeta\ngamma", cursor: 0, keys: seq("ddu<C-r>") },

  // Ex commands: :w, :write, :wq, :s
  { id: "ex_w", text: "hello\n", cursor: 0, keys: seq(":w<CR>") },
  { id: "ex_write", text: "hello\n", cursor: 0, keys: seq(":write<CR>") },
  { id: "ex_wq", text: "hello\n", cursor: 0, keys: seq(":wq<CR>") },
  {
    id: "ex_sub_global",
    text: "foo one foo\nfoo two\n",
    cursor: 0,
    keys: seq(":%s/foo/bar/g<CR>"),
  },
];

function feedDialogKey(dialogInput, key) {
  if (key === "<CR>" || key === "<Enter>") {
    dialogInput.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true }),
    );
    return;
  }
  if (key === "<Esc>" || key === "<C-[>") {
    dialogInput.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Escape", keyCode: 27, bubbles: true }),
    );
    return;
  }
  if (key === "<BS>") {
    dialogInput.value = dialogInput.value.slice(0, -1);
    return;
  }
  dialogInput.value += key === "<Space>" ? " " : key;
}

function insertTextForKey(key) {
  if (key === "<CR>" || key === "<Enter>") return "\n";
  if (key === "<Tab>") return "\t";
  if (key === "<Space>") return " ";
  return key;
}

function feedInsertKey(view, cm, key) {
  if (key === "<BS>") {
    const pos = view.state.selection.main.head;
    if (pos > 0) {
      view.dispatch({ changes: { from: pos - 1, to: pos, insert: "" } });
    }
    return;
  }
  const insertText = insertTextForKey(key);
  const { from, to } = view.state.selection.main;
  let replaceTo = to;
  if (cm.state.overwrite && from === to && insertText !== "\n") {
    const line = view.state.doc.lineAt(from);
    if (from < line.to) {
      replaceTo = from + 1;
    }
  }
  view.dispatch({
    changes: { from, to: replaceTo, insert: insertText },
    selection: { anchor: from + insertText.length },
  });
}

function readCodeMirrorMode(cm) {
  const vimState = cm.state.vim;
  if (vimState?.insertMode) {
    return cm.state.overwrite ? "REPLACE" : "INSERT";
  }
  if (vimState?.visualMode) {
    if (vimState.visualLine) return "VISUAL LINE";
    if (vimState.visualBlock) return "VISUAL BLOCK";
    return "VISUAL";
  }
  return "NORMAL";
}

function runCodeMirrorCase(testCase) {
  const root = document.getElementById("root");
  root.innerHTML = "";
  const counter = { count: 0 };
  activeSaveCounter = counter;
  Vim.resetVimGlobalState_();

  const view = new EditorView({
    parent: root,
    state: EditorState.create({
      doc: testCase.text,
      selection: { anchor: testCase.cursor },
      extensions: [vim(), history(), EditorState.allowMultipleSelections.of(true)],
    }),
  });
  const cm = getCM(view);

  for (const key of testCase.keys) {
    const dialogInput = root.querySelector("input");
    if (dialogInput) {
      feedDialogKey(dialogInput, key);
      continue;
    }
    if (cm.state.vim?.insertMode && key !== "<Esc>" && key !== "<C-[>") {
      feedInsertKey(view, cm, key);
      continue;
    }
    Vim.handleKey(cm, key, "user");
  }

  const result = {
    id: testCase.id,
    text: view.state.doc.toString(),
    cursor: view.state.selection.main.head,
    mode: readCodeMirrorMode(cm),
    saved: counter.count,
  };

  view.destroy();
  activeSaveCounter = null;
  return result;
}

function runPaseoVimCases(cases) {
  const proc = spawnSync(
    "cargo",
    ["run", "--quiet", "--manifest-path", vimCrateManifest, "--example", "parity_runner"],
    {
      input: JSON.stringify(cases),
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    },
  );
  if (proc.status !== 0) {
    throw new Error(`paseo-vim parity_runner failed (${proc.status}):\n${proc.stderr}`);
  }
  return JSON.parse(proc.stdout);
}

const paseoResults = runPaseoVimCases(CASES);
assert.equal(paseoResults.length, CASES.length);

const failures = [];
for (let i = 0; i < CASES.length; i++) {
  const testCase = CASES[i];
  const expected = runCodeMirrorCase(testCase);
  const actual = paseoResults[i];
  const mismatches = [];
  if (actual.text !== expected.text) {
    mismatches.push(
      `text: paseo=${JSON.stringify(actual.text)} vs codemirror=${JSON.stringify(expected.text)}`,
    );
  }
  if (actual.cursor !== expected.cursor) {
    mismatches.push(`cursor: paseo=${actual.cursor} vs codemirror=${expected.cursor}`);
  }
  if (actual.mode !== expected.mode) {
    mismatches.push(`mode: paseo=${actual.mode} vs codemirror=${expected.mode}`);
  }
  if (actual.saved !== expected.saved) {
    mismatches.push(`saved: paseo=${actual.saved} vs codemirror=${expected.saved}`);
  }
  if (mismatches.length > 0) {
    failures.push(`${testCase.id}: ${mismatches.join("; ")}`);
  }
}

if (failures.length > 0) {
  console.error(`Vim parity failures (${failures.length}/${CASES.length}):`);
  for (const failure of failures) {
    console.error(`  - ${failure}`);
  }
  process.exit(1);
}

console.log(
  `Vim differential parity passed: ${CASES.length}/${CASES.length} cases matched @replit/codemirror-vim.`,
);
process.exit(0);
