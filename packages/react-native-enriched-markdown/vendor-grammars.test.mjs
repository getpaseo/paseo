import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { verifyGrammarTarball } from './vendor-grammars.mjs';

const bytes = Buffer.from('real archive bytes');
const sha256 = createHash('sha256').update(bytes).digest('hex');

test('rejects a missing grammar hash', () => {
  assert.throws(() => verifyGrammarTarball(bytes, undefined), /sha256 missing/);
});
test('rejects changed grammar bytes', () => {
  assert.throws(() => verifyGrammarTarball(Buffer.from('tampered'), sha256), /sha256 mismatch/);
});
test('accepts matching grammar bytes', () => {
  assert.doesNotThrow(() => verifyGrammarTarball(bytes, sha256));
});
