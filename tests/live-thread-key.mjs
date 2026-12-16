// Invoked only by the disposable Engine integration fixture.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Threadify } from '../src/index.js';
const { THREADIFY_ENGINE_URL: engineUrl, THREADIFY_API_KEY: apiKey, THREADIFY_RULEBOOK: rulebook } = process.env;
const a = await Threadify.connect(engineUrl, apiKey, 'worker-service');
const b = await Threadify.connect(engineUrl, apiKey, 'worker-service');
const session = randomUUID();
try {
  const first = await a.thread(session, { label: 'Rulebook session', rulebook, refs: { customerId: 'customer-1' } });
  const resumed = await b.thread(session);
  assert.equal(resumed.threadId, first.threadId);
  assert.equal(resumed.rulebookName, rulebook);
  assert.equal(resumed.rulebookVersion, 1);
  assert.equal(resumed.refs.customerId, 'customer-1');
  await assert.rejects(b.thread(session, { rulebook: 'wrong-rulebook' }), /rulebook conflicts/);
  await resumed.step('received', ctx => ctx.idempotencyKey('first-turn'));
  const freeKey = randomUUID();
  const concurrent = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? a : b).thread(freeKey, { label: 'Agent session' })));
  assert.equal(new Set(concurrent.map(t => t.threadId)).size, 1);
  const free = concurrent[0];
  assert.equal((await b.thread(freeKey)).threadId, free.threadId);
  await free.complete('Session finished');
  await assert.rejects(b.thread(freeKey), /completed thread/);
  await assert.rejects(free.step('late', () => {}), /completed thread/);
  console.log(JSON.stringify({ threadId: free.threadId, threadKey: freeKey, rulebookThreadId: first.threadId }));
} finally { await Promise.allSettled([a.close(), b.close()]); }
