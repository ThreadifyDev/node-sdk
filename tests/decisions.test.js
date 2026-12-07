import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

test('CommonJS package exposes can and waitFor, and no should/next/waitForValidation', () => {
  const require = createRequire(import.meta.url);
  const { ThreadInstance: CjsThreadInstance } = require('../dist/index.cjs');
  assert.equal(typeof CjsThreadInstance.prototype.can, 'function');
  assert.equal(typeof CjsThreadInstance.prototype.waitFor, 'function');
  assert.equal(CjsThreadInstance.prototype.should, undefined);
  assert.equal(CjsThreadInstance.prototype.next, undefined);
  assert.equal(CjsThreadInstance.prototype.waitForValidation, undefined);
});
