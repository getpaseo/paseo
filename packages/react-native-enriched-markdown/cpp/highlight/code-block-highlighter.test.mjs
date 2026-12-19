// Compiles the real highlighter with every vendored grammar and reads it back
// through its public seam. Needs a C/C++ compiler and the vendored grammars that
// `npm install` downloads.
//
//   node --test packages/react-native-enriched-markdown/cpp/highlight/code-block-highlighter.test.mjs

import { strict as assert } from 'node:assert';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { rolesModule } from './gen-roles.mjs';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const vendor = path.join(here, 'vendor');
const manifest = JSON.parse(fs.readFileSync(path.join(here, 'grammar-versions.json'), 'utf8'));
const LANGUAGES = Object.keys(manifest.grammars);

// The order native role indices follow.
const ROLES = JSON.parse(
  fs.readFileSync(path.join(here, '../../src/codeHighlightRoles.json'), 'utf8'),
);

test('JavaScript has the roles in the order native code is checked against', () => {
  const generated = fs.readFileSync(path.join(here, '../../src/codeHighlightRoles.ts'), 'utf8');

  assert.equal(generated, rolesModule(ROLES), 'run cpp/highlight/gen-roles.mjs');
});

test('turns the triplets the module answers with into named spans', async () => {
  const { createCodeHighlighter } = await import('../../lib/module/codeHighlighter.js');
  // One span for every role, at the index native code gives it.
  const highlighter = createCodeHighlighter({
    highlightCode: () => ROLES.flatMap((_, index) => [index, index + 1, index]),
    highlightSource: async () => null,
    isLanguageSupported: () => true,
  });

  assert.deepEqual(
    [...highlighter.highlight('x', 'ts')],
    ROLES.map((role, index) => ({ from: index, to: index + 1, role })),
  );
  assert.equal(await highlighter.highlightOffThread('x', 'kotlin'), null);
});

const DRIVER = `
#include "CodeBlockHighlighter.hpp"
#include <cstdio>
#include <cstring>
#include <fstream>
#include <sstream>
#include <string>

int main(int argc, char **argv) {
  std::string command = argv[1];
  std::string argument = argc > 2 ? argv[2] : "";
  if (command == "capture") {
    auto type = Markdown::highlightTokenTypeForCapture(argument);
    std::printf("%d", type ? static_cast<int>(*type) : -1);
    return 0;
  }
  if (command == "supported") {
    std::printf("%d", Markdown::isLanguageSupported(argument) ? 1 : 0);
    return 0;
  }
  std::ifstream file(argv[3], std::ios::binary);
  std::stringstream code;
  code << file.rdbuf();
  auto limits = command == "source" ? Markdown::kSourceFileLimits : Markdown::kCodeBlockLimits;
  auto tokens = Markdown::highlightCode(code.str(), argument, limits);
  if (!tokens) {
    std::printf("unsupported");
    return 0;
  }
  for (const auto &token : *tokens) {
    std::printf("%u %u %d\\n", token.start, token.end, static_cast<int>(token.type));
  }
  return 0;
}
`;

let workdir;
let driver;

async function compile(compiler, args, source, object) {
  await run(compiler, [...args, '-c', source, '-o', object], { maxBuffer: 64 * 1024 * 1024 });
  return object;
}

before(async () => {
  workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-block-highlighter-'));
  const registry = path.join(workdir, 'registry');
  execFileSync(process.execPath, [
    path.join(here, 'gen-registry.mjs'),
    '--vendor-dir', vendor,
    '--languages', LANGUAGES.join(','),
    '--out', registry,
  ]);
  const cc = process.env.CC ?? 'cc';
  const cxx = process.env.CXX ?? 'c++';
  const runtime = path.join(vendor, 'tree-sitter');
  const cFlags = ['-std=c11', '-D_DEFAULT_SOURCE'];
  const cxxFlags = [
    '-std=c++17',
    '-DENRICHED_MARKDOWN_CODE_HIGHLIGHT=1',
    `-I${here}`,
    `-I${registry}`,
    `-I${path.join(runtime, 'include')}`,
  ];

  const builds = [
    compile(
      cc,
      [...cFlags, `-I${path.join(runtime, 'include')}`, `-I${path.join(runtime, 'src')}`],
      path.join(runtime, 'src/lib.c'),
      path.join(workdir, 'runtime.o'),
    ),
  ];
  for (const language of LANGUAGES) {
    const grammar = path.join(vendor, 'grammars', language);
    // Only the scanner is optional: a missing parser fails the compile.
    const units = ['parser'];
    if (fs.existsSync(path.join(grammar, 'scanner.c'))) units.push('scanner');
    for (const unit of units) {
      const source = path.join(grammar, `${unit}.c`);
      const object = path.join(workdir, `${language}.${unit}.o`);
      builds.push(compile(cc, [...cFlags, `-I${grammar}`], source, object));
    }
  }
  const driverSource = path.join(workdir, 'driver.cpp');
  fs.writeFileSync(driverSource, DRIVER);
  // Every translation unit beside this test, as the iOS and Android builds take them.
  const highlighterSources = fs
    .readdirSync(here)
    .filter((file) => file.endsWith('.cpp'))
    .map((file) => path.join(here, file));
  const registrySource = path.join(registry, 'generated_registry.cpp');
  for (const source of [driverSource, registrySource, ...highlighterSources]) {
    const object = path.join(workdir, `${path.basename(source, '.cpp')}.o`);
    builds.push(compile(cxx, cxxFlags, source, object));
  }
  const objects = await Promise.all(builds);
  driver = path.join(workdir, 'driver');
  await run(cxx, [...objects, '-o', driver, '-lpthread']);
});

after(() => {
  if (workdir) fs.rmSync(workdir, { recursive: true, force: true });
});

function ask(...args) {
  return execFileSync(driver, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

/** `null` when the highlighter declines the input. */
function highlight(code, language, command = 'block') {
  const file = path.join(workdir, 'code');
  fs.writeFileSync(file, code);
  const output = ask(command, language, file);
  if (output === 'unsupported') return null;
  return output
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [start, end, type] = line.split(' ').map(Number);
      return { start, end, role: ROLES[type], text: code.slice(start, end) };
    });
}

/** The role of each occurrence of `text`, `null` when it is left uncolored. */
function rolesOf(code, language, text) {
  const tokens = highlight(code, language);
  const roles = [];
  for (let at = code.indexOf(text); at !== -1; at = code.indexOf(text, at + text.length)) {
    const token = tokens.find((t) => t.start <= at && at + text.length <= t.end);
    roles.push(token?.role ?? null);
  }
  return roles;
}

test('the committed default registry matches the vendored queries', () => {
  const defaults = LANGUAGES.filter((id) => manifest.grammars[id].default);
  const fresh = path.join(workdir, 'default-registry');
  execFileSync(process.execPath, [
    path.join(here, 'gen-registry.mjs'),
    '--vendor-dir', vendor,
    '--languages', defaults.join(','),
    '--out', fresh,
  ]);
  for (const file of ['generated_queries.h', 'generated_registry.cpp']) {
    assert.equal(
      fs.readFileSync(path.join(vendor, 'generated', file), 'utf8'),
      fs.readFileSync(path.join(fresh, file), 'utf8'),
      file,
    );
  }
});

describe('capture names', () => {
  const captures = {
    keyword: ['keyword', 'keyword.function', 'conditional', 'repeat', 'include'],
    comment: ['comment', 'comment.documentation'],
    string: ['string', 'string.special', 'character', 'text.literal'],
    number: ['number', 'float'],
    literal: ['boolean', 'constant', 'constant.builtin', 'string.special.symbol'],
    function: ['function', 'function.method', 'function.call', 'method'],
    definition: ['definition', 'function.definition', 'property.definition'],
    class: ['constructor', 'class'],
    type: ['type', 'type.builtin', 'module', 'namespace'],
    tag: ['tag', 'tag.error'],
    attribute: ['attribute'],
    property: ['property', 'field', 'variable.member', 'string.special.key'],
    variable: ['variable', 'variable.builtin', 'variable.parameter', 'parameter'],
    operator: ['operator'],
    punctuation: ['punctuation.bracket', 'punctuation.delimiter', 'delimiter'],
    regexp: ['regexp', 'regex', 'string.regex', 'string.special.regex'],
    escape: ['escape', 'string.escape'],
    meta: ['meta', 'preproc', 'label'],
    heading: ['heading', 'title', 'text.title', 'markup.heading'],
    link: ['link_uri', 'link_text', 'text.uri', 'text.reference', 'markup.link'],
    diffAddition: ['diff.plus', 'addition', 'markup.inserted'],
    diffDeletion: ['diff.minus', 'deletion', 'markup.deleted'],
  };

  test('cover every role', () => {
    assert.deepEqual(Object.keys(captures), ROLES);
  });

  for (const [role, names] of Object.entries(captures)) {
    test(`${names.join(', ')} paint as ${role}`, () => {
      for (const name of names) {
        assert.equal(ROLES[Number(ask('capture', name))], role, name);
      }
    });
  }

  test('leave unknown captures alone', () => {
    for (const name of ['spell', 'embedded', 'none', 'typename']) {
      assert.equal(ask('capture', name), '-1', name);
    }
  });
});

describe('highlighting', () => {
  test('evaluates query predicates instead of applying every guarded pattern', () => {
    const js = 'const total = sum(items);\nrequire("x");';
    assert.deepEqual(rolesOf(js, 'js', 'total'), ['variable']);
    assert.deepEqual(rolesOf(js, 'js', 'items'), ['variable']);
    assert.deepEqual(rolesOf(js, 'js', 'sum'), ['function']);
    assert.deepEqual(rolesOf(js, 'js', 'require'), ['function']);
    assert.deepEqual(rolesOf('MAX_SIZE = x\n', 'py', 'MAX_SIZE'), ['literal']);
    assert.deepEqual(rolesOf('MAX_SIZE = x\n', 'py', 'x'), ['variable']);
  });

  test('lets a pattern that says more outrank one that names every identifier', () => {
    const go = 'func main() { fmt.Println(x) }';
    assert.deepEqual(rolesOf(go, 'go', 'Println'), ['function']);
    assert.deepEqual(rolesOf(go, 'go', 'main'), ['function']);
    assert.deepEqual(rolesOf('{"key": "value"}', 'json', 'key'), ['property']);
    assert.deepEqual(rolesOf('{"key": "value"}', 'json', 'value'), ['string']);
    assert.deepEqual(rolesOf('private\ndef f(x)\n  x\nend\n', 'rb', 'private'), ['keyword']);
    assert.deepEqual(rolesOf('private\ndef f(x)\n  x\nend\n', 'rb', 'x'), ['variable', 'variable']);
    assert.deepEqual(rolesOf('os.path.join(a)', 'py', 'join'), ['function']);
    assert.deepEqual(rolesOf('a:hover { color: red }', 'css', 'hover'), ['attribute']);
  });

  test('tells regular expressions, escapes and classes apart from strings', () => {
    const js = 'new Foo(/a+/g, "b\\n");';
    assert.deepEqual(rolesOf(js, 'js', '/a+/g'), ['regexp']);
    assert.deepEqual(rolesOf(js, 'js', 'Foo'), ['class']);
    assert.deepEqual(rolesOf('x = "a\\n"\n', 'py', '\\n'), ['escape']);
  });

  test('paints interpolated code as code, not as the surrounding string', () => {
    const js = 'const s = `a ${name} b`;';
    assert.deepEqual(rolesOf(js, 'js', 'name'), ['variable']);
    assert.deepEqual(rolesOf(js, 'js', 'a '), ['string']);
  });

  test('separates intrinsic JSX tags from components', () => {
    const code = 'const a = <View id="x"><div>hi</div></View>;';
    for (const language of ['tsx', 'jsx', 'js']) {
      assert.deepEqual(rolesOf(code, language, 'View'), ['class', 'class'], language);
      assert.deepEqual(rolesOf(code, language, 'div'), ['tag', 'tag'], language);
      assert.deepEqual(rolesOf(code, language, 'id'), ['attribute'], language);
      assert.deepEqual(rolesOf(code, language, '</'), ['punctuation', 'punctuation'], language);
      assert.deepEqual(rolesOf('<Menu.Item />', language, 'Menu'), ['class'], language);
      assert.deepEqual(rolesOf('<Menu.Item />', language, 'Item'), ['class'], language);
    }
    assert.deepEqual(rolesOf('const a: Foo = 1;', 'ts', 'const'), ['keyword']);
  });

  test('does not take a capital letter in TypeScript to mean a type', () => {
    const code = 'const MAX_COUNT: Limit = new Foo(LIMIT_0);\nfunction App(props: P) {}';
    for (const language of ['ts', 'tsx']) {
      assert.deepEqual(rolesOf(code, language, 'MAX_COUNT'), ['literal'], language);
      assert.deepEqual(rolesOf(code, language, 'LIMIT_0'), ['literal'], language);
      assert.deepEqual(rolesOf(code, language, 'Foo'), ['class'], language);
      assert.deepEqual(rolesOf(code, language, 'App'), ['function'], language);
      assert.deepEqual(rolesOf(code, language, 'Limit'), ['type'], language);
      assert.deepEqual(rolesOf('enum Color { A }', language, 'Color'), ['type'], language);
    }
  });

  test('paints markdown headings and links', () => {
    const md = '# Title\n\n[ref]: http://example.com\n';
    assert.deepEqual(rolesOf(md, 'md', 'Title'), ['heading']);
    assert.deepEqual(rolesOf(md, 'md', 'http://example.com'), ['link']);
  });

  test('counts offsets in UTF-16 code units', () => {
    const code = 'const s = "é 中 😀"; // 👩‍💻\nfoo(1);';
    const tokens = highlight(code, 'ts');
    assert.equal(tokens.find((t) => t.role === 'string').text, '"é 中 😀"');
    assert.equal(tokens.find((t) => t.role === 'comment').text, '// 👩‍💻');
    assert.equal(tokens.find((t) => t.role === 'number').text, '1');
  });

  test('keeps code block caps tight and lets source files be larger', () => {
    const manyLines = 'x = 1\n'.repeat(3000);
    assert.equal(highlight(manyLines, 'py'), null);
    assert.ok(highlight(manyLines, 'py', 'source').length > 0);

    const overBlockBytes = `x = "${'a'.repeat(60 * 1024)}"\n`;
    assert.equal(highlight(overBlockBytes, 'py'), null);
    assert.ok(highlight(overBlockBytes, 'py', 'source').length > 0);

    const overSourceBytes = `x = "${'a'.repeat(1024 * 1024)}"\n`;
    assert.equal(highlight(overSourceBytes, 'py', 'source'), null);
  });

  test('survives an identifier too long to run a regular expression over', () => {
    const code = `const ${'A'.repeat(40 * 1024)} = 1;`;
    assert.deepEqual(rolesOf(code, 'js', 'const'), ['keyword']);
  });

  test('says which languages it has a grammar for', () => {
    for (const language of ['ts', 'typescript', 'tsx', 'jsx', 'csharp', 'cpp', 'ruby', 'sh']) {
      assert.equal(ask('supported', language), '1', language);
    }
    for (const language of ['', 'kotlin', 'sql', 'toml']) {
      assert.equal(ask('supported', language), '0', language);
    }
  });
});
