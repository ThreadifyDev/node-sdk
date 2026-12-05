import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Connection } from '../src/Thread.js';
const require = createRequire(import.meta.url);

for (const [format, ConnectionClass] of [['ESM', Connection], ['CommonJS', require('../dist/Thread.cjs').Connection]]) {
  // Fake Engine: answers every request on a later turn, like a real socket.
  function fixture(t, respond = (q, send) => send({})) {
    const ws = new EventEmitter(); ws.readyState = 1;
    const sent = [];
    ws.send = raw => {
      const q = JSON.parse(raw);
      sent.push(q);
      setImmediate(() => respond(q, body => ws.emit('message', Buffer.from(JSON.stringify({
        action: q.action, requestId: q.requestId, status: 'success', ...body,
      })))));
    };
    // Like the ws library: closing emits 'close', which rejects pending requests.
    ws.close = () => { if (ws.readyState === 3) return; ws.readyState = 3; setImmediate(() => ws.emit('close', 1000, Buffer.alloc(0))); };
    const connection = new ConnectionClass(ws, 'key', 'minion-focus');
    connection.isConnected = true;
    t.after(() => ws.close());
    return { connection, sent, ws };
  }

  test(`${format}: record sends the thread key and the step in one message`, async t => {
    const { connection, sent } = fixture(t, (q, send) => send({ threadId: 'thread-1', threadKey: q.threadKey, stepId: 'step-1' }));
    const result = await connection.record(' minion-focus:start ', 'start', {
      context: { durationMs: 12, ok: true }, message: 'done',
      thread: { label: 'minion-focus start', contract: 'focus:2', role: 'runner', refs: { user: 'u1' }, tags: ['cli'] },
    });
    assert.equal(sent.length, 1, 'no separate thread() round trip');
    const [q] = sent;
    assert.equal(q.action, 'recordThreadEvent');
    assert.equal(q.threadKey, 'minion-focus:start');
    assert.equal('threadId' in q, false);
    assert.equal(q.stepName, 'start');
    assert.equal(q.status, 'success');
    assert.equal(q.serviceName, 'minion-focus');
    assert.deepEqual(q.context, { durationMs: '12', ok: 'true' });
    assert.equal(q.threadify_metadata.message, 'done');
    assert.deepEqual(q.thread, { label: 'minion-focus start', contractName: 'focus:2', role: 'runner', refs: { user: 'u1' }, tags: ['cli'] });
    assert.ok(q.requestId, 'responses are correlated by request ID');
    assert.equal(result.threadId, 'thread-1');
    assert.equal(result.threadKey, 'minion-focus:start');
    assert.equal(result.stepId, 'step-1');
    assert.equal(result.status, 'success');
  });

  test(`${format}: record uses the same default idempotency key as step()`, async t => {
    const { connection, sent } = fixture(t, (q, send) => send({ threadId: 'thread-1', threadKey: q.threadKey, stepId: 's' }));
    await connection.record('k', 'charge', { context: { orderId: 'A1' }, status: 'failed' });
    const step = new (ConnectionClass === Connection ? (await import('../src/ThreadStep.js')).ThreadStep : require('../dist/ThreadStep.cjs').ThreadStep)('charge', { threadId: 't' });
    step.addContext({ orderId: 'A1' });
    assert.equal(sent[0].idempotencyKey, step._generateIdempotencyKey());
    assert.equal(sent[0].status, 'failed');
    assert.equal('thread' in sent[0], false, 'no thread options when none are given');
    await connection.record('k', 'charge', { idempotencyKey: 'run-7' });
    assert.equal(sent[1].idempotencyKey, 'run-7');
  });

  test(`${format}: record reports duplicates without throwing`, async t => {
    const { connection } = fixture(t, (q, send) => send({ status: 'error', message: 'Step with this signature already recorded', isDuplicate: true, threadId: 'thread-1', threadKey: q.threadKey }));
    const result = await connection.record('k', 'charge');
    assert.equal(result.duplicate, true);
    assert.equal(result.threadId, 'thread-1');
  });

  test(`${format}: record returns validation when waitFor is set`, async t => {
    const { connection, sent } = fixture(t, (q, send) => send({ threadId: 't', threadKey: q.threadKey, stepId: 'e1', validation: { decision: 'passed', stepId: 'e1', threadId: 't', stepName: 'charge' } }));
    const result = await connection.record('k', 'charge', { waitFor: true, timeout: 2000 });
    assert.equal(sent[0].waitFor, true);
    assert.equal(sent[0].timeoutMs, 2000);
    assert.equal(result.validation.decision, 'passed');
  });

  test(`${format}: record errors carry the key, and an old Engine gets a clear message`, async t => {
    const { connection } = fixture(t, (q, send) => send({ status: 'error', message: q.threadKey === 'old' ? 'Thread ID is required' : 'Cannot add steps to completed thread' }));
    await assert.rejects(connection.record('done', 'x'), e => /completed thread/.test(e.message) && e.threadKey === 'done' && typeof e.idempotencyKey === 'string');
    await assert.rejects(connection.record('old', 'x'), /does not accept threadKey/);
  });

  test(`${format}: invalid record input never reaches the Engine`, async t => {
    const { connection, sent } = fixture(t);
    for (const key of [undefined, '', ' ', 42, 'é'.repeat(513)]) await assert.rejects(connection.record(key, 's'), TypeError);
    for (const name of [undefined, '', ' ']) await assert.rejects(connection.record('k', name), TypeError);
    await assert.rejects(connection.record('k', 's', { status: 'skipped' }), TypeError);
    await assert.rejects(connection.record('k', 's', { stauts: 'success' }), /Unknown record option/);
    await assert.rejects(connection.record('k', 's', { thread: { contractName: 'x' } }), /Unknown thread option/);
    await assert.rejects(connection.record('k', 's', { thread: { refs: { a: 1 } } }), TypeError);
    connection._browserSession = true;
    await assert.rejects(connection.record('k', 's'), /not available in browser sessions/);
    connection._browserSession = false;
    connection.isConnected = false;
    await assert.rejects(connection.record('k', 's'), /Not connected/);
    assert.equal(sent.length, 0);
  });

  test(`${format}: close lets an in-flight thread() and its follow-up step finish first`, async t => {
    // The original bug: close() arrived between the thread reply and the step.
    const { connection, sent } = fixture(t, (q, send) => send(q.action === 'thread' ? { threadId: 't1', threadKey: q.threadKey } : {}));
    const reported = (async () => {
      const thread = await connection.thread('minion-focus:start');
      await thread.step('start').success();
    })();
    await connection.close();
    await reported;
    assert.deepEqual(sent.map(q => q.action), ['thread', 'recordThreadEvent', 'closeConnection']);
  });

  test(`${format}: close waits no longer than its timeout for a silent Engine`, async t => {
    const { connection, sent } = fixture(t, (q, send) => { if (q.action === 'closeConnection') send({}); });
    const hung = connection.thread('never-answered', {}).catch(() => {});
    const started = Date.now();
    await connection.close({ timeout: 100 });
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 90 && elapsed < 1000, `closed after ${elapsed}ms`);
    assert.equal(sent.at(-1).action, 'closeConnection');
    await hung;
  });

  test(`${format}: close resolves even if the Engine never acknowledges it`, async t => {
    const { connection, ws } = fixture(t, () => {});
    const started = Date.now();
    await connection.close({ timeout: 0 });
    assert.ok(Date.now() - started < 2000);
    assert.equal(ws.readyState, 3);
    assert.equal(connection.isConnected, false);
  });

  test(`${format}: close rejects a bad timeout without closing`, async t => {
    const { connection, sent, ws } = fixture(t);
    for (const timeout of [-1, Infinity, NaN]) await assert.rejects(connection.close({ timeout }), TypeError);
    assert.equal(ws.readyState, 1);
    assert.equal(sent.length, 0);
  });
}
