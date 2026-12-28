// node --test desktop/cpp/tests/GpuiMarkdownCache.test.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

test('the GPUI markdown caches keep and drop what they should', (t) => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpui-markdown-cache-'));
  t.after(() => fs.rmSync(workdir, { recursive: true, force: true }));
  const binary = path.join(workdir, 'cache-test');
  execFileSync(process.env.CXX ?? 'c++', [
    '-std=c++17',
    '-Wall',
    '-Werror',
    '-pthread',
    path.join(here, 'GpuiMarkdownCacheTest.cpp'),
    '-o',
    binary,
  ]);
  execFileSync(binary, { stdio: 'inherit' });
});
