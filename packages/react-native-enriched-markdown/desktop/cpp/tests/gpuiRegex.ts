// Runs the GPUI bridge's regex code from a JavaScript test. It compiles GpuiMarkdownRegexProbe.cpp,
// which needs a C++ compiler and the Boost headers. Set BOOST_INCLUDE_DIR when they are not in
// /usr/include.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const boostInclude = process.env.BOOST_INCLUDE_DIR ?? '/usr/include';

export const canBuildGpuiRegex = existsSync(
  path.join(boostInclude, 'boost/regex.hpp')
);

export function buildGpuiRegex() {
  const workdir = mkdtempSync(path.join(tmpdir(), 'gpui-markdown-regex-'));
  const probe = path.join(workdir, 'probe');
  execFileSync(process.env.CXX ?? 'c++', [
    '-std=c++20',
    // Keeps /usr/include behind the compiler's own headers.
    '-idirafter',
    boostInclude,
    '-I',
    path.resolve(__dirname, '../../../cpp/parser'),
    path.join(__dirname, 'GpuiMarkdownRegexProbe.cpp'),
    '-o',
    probe,
  ]);
  const run = (args: string[]) =>
    execFileSync(probe, args, { encoding: 'utf8' }).trim();

  return {
    /** The substrings of `text` that `pattern` turns into links. */
    findLinks(pattern: string, text: string): string[] {
      const output = run(['matches', pattern, text]);
      if (!output) return [];
      return output.split('\n').map((line) => {
        const [start, end] = line.split(' ').map(Number);
        return text.slice(start, end);
      });
    },
    /** Index of the first of `patterns` found in `text`, or null. */
    firstMatchingPattern(text: string, patterns: string[]): number | null {
      const output = run(['variant', text, ...patterns]);
      return output === 'none' ? null : Number(output);
    },
    dispose() {
      rmSync(workdir, { recursive: true, force: true });
    },
  };
}
