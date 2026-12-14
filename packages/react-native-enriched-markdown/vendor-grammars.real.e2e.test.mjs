import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(here, 'cpp/highlight/grammar-versions.json'), 'utf8'));
const artifactDir = path.resolve('.artifacts');

test('vendors only a verified npm grammar archive', () => {
  mkdirSync(artifactDir, { recursive: true });
  const root = mkdtempSync(path.join(artifactDir, 'grammar-test-'));
  try {
    const runtime = path.join(root, 'runtime');
    mkdirSync(path.join(runtime, 'src'), { recursive: true });
    mkdirSync(path.join(runtime, 'include/tree_sitter'), { recursive: true });
    writeFileSync(path.join(runtime, 'src/lib.c'), '');
    writeFileSync(path.join(runtime, 'include/tree_sitter/api.h'), '');
    const vendor = path.join(root, 'vendor');
    const manifestPath = path.join(root, 'manifest.json');
    const run = (sha256) => {
      const spec = { ...manifest.grammars.json, sha256 };
      writeFileSync(manifestPath, JSON.stringify({ ...manifest, grammars: { json: spec } }));
      return spawnSync(process.execPath, [path.join(here, 'vendor-grammars.mjs'), '--from-npm', '--only', 'json', '--runtime-src', runtime, '--vendor-dir', vendor, '--manifest', manifestPath], { encoding: 'utf8' });
    };
    const missing = run(undefined);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /sha256 missing/);
    assert.equal(existsSync(path.join(vendor, 'grammars/json')), false);
    const wrong = run('0'.repeat(64));
    assert.notEqual(wrong.status, 0);
    assert.match(wrong.stderr, /sha256 mismatch/);
    assert.equal(existsSync(path.join(vendor, 'grammars/json')), false);
    const tempDir = path.join(root, 'tmp');
    mkdirSync(tempDir);
    const broken = structuredClone(manifest);
    broken.grammars.rust.sha256 = '0'.repeat(64);
    writeFileSync(manifestPath, JSON.stringify(broken));
    const batch = spawnSync(process.execPath, [path.join(here, 'vendor-grammars.mjs'), '--from-npm', '--runtime-src', runtime, '--vendor-dir', vendor, '--manifest', manifestPath], { encoding: 'utf8', env: { ...process.env, TMPDIR: tempDir } });
    assert.notEqual(batch.status, 0);
    assert.match(batch.stderr, /sha256 mismatch/);
    assert.deepEqual(readdirSync(tempDir), []);
    const valid = run(manifest.grammars.json.sha256);
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(existsSync(path.join(vendor, 'grammars/json/parser.c')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
