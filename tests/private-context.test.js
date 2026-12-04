import test from 'node:test';
import assert from 'node:assert/strict';
import { ThreadStep } from '../src/ThreadStep.js';

test('addContext rejects the removed private flag instead of silently ignoring it', () => {
  const step = new ThreadStep('payment', { threadId: 'thread-1' });
  assert.throws(() => step.addContext({ cardLast4: '4242' }, true), /no private context/);
  step.addContext({ amount: 10 });
  assert.deepEqual(step.getContext(), { amount: '10' });
});
