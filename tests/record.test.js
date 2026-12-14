import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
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

  test(`${format}: a callback sends the key and timed step only after the callback settles`, async t => {
    const { connection, sent } = fixture(t, (q, send) => send({ threadId: 'thread-1', threadKey: q.threadKey, stepId: 'step-1' }));
    const ctx = await connection.step(' minion-focus:start ', 'start', async ctx => {
      ctx.thread({ label: 'minion-focus start', rulebook: 'focus:2', role: 'runner', refs: { user: 'u1' }, tags: ['cli'] });
      ctx.addContext({ durationMs: 12, ok: true });
      ctx.success('done');
      assert.equal(ctx.result, undefined);
      await delay(10);
      ctx.addContext({ count: 2 });
      assert.equal(sent.length, 0);
      return ctx;
    });
    assert.equal(sent.length, 1);
    const [q] = sent;
    assert.equal(q.action, 'recordThreadEvent');
    assert.equal(q.threadKey, 'minion-focus:start');
    assert.equal('threadId' in q, false);
    assert.equal(q.stepName, 'start');
    assert.equal(q.status, 'success');
    assert.equal(q.serviceName, 'minion-focus');
    assert.ok(Date.parse(q.finishedAt) > Date.parse(q.startedAt));
    assert.deepEqual(q.context, { durationMs: '12', ok: 'true', count: '2' });
    assert.equal(q.threadify_metadata.message, 'done');
    assert.deepEqual(q.thread, { label: 'minion-focus start', rulebookName: 'focus:2', role: 'runner', refs: { user: 'u1' }, tags: ['cli'] });
    assert.ok(q.requestId);
    assert.equal(ctx.result.threadId, 'thread-1');
    assert.equal(ctx.result.threadKey, 'minion-focus:start');
    assert.equal(ctx.result.stepId, 'step-1');
    assert.equal(ctx.result.status, 'success');
    assert.throws(() => ctx.success('too late'), /already finished/);
  });

  test(`${format}: IDs write directly, never become keys, and use the same default idempotency key`, async t => {
    const { connection, sent } = fixture(t, (q, send) => send({ threadId: 't', threadKey: q.threadKey, stepId: 's' }));
    const value = { private: 'never send this' };
    const reported = await connection.step('k', 'charge', ctx => {
      ctx.addContext({ orderId: 'A1' });
      ctx.failed('Declined');
      return value;
    });
    assert.equal(reported, value);
    assert.equal(sent[0].status, 'failed');
    assert.equal(sent[0].threadify_metadata.message, 'Declined');
    assert.equal(JSON.stringify(sent[0]).includes(value.private), false);
    assert.equal('thread' in sent[0], false);
    await connection.step({ threadId: ' t ' }, 'charge', ctx => {
      ctx.serviceName('payments');
      ctx.addContext({ orderId: 'A1' });
    });
    assert.equal(sent.length, 2);
    assert.equal(sent[1].threadId, 't');
    assert.equal('threadKey' in sent[1], false);
    assert.equal(sent[1].serviceName, 'payments');
    assert.equal(sent[0].idempotencyKey, sent[1].idempotencyKey);
    await connection.step('k', 'charge', ctx => ctx.idempotencyKey('run-7'));
    assert.equal(sent[2].idempotencyKey, 'run-7');
  });

  test(`${format}: direct key and ID reports consume only their own outstanding reservations`, async t => {
    const { connection, sent } = fixture(t, (q, send) => {
      if (q.action === 'can') send({ decision: q.cancel ? 'cancelled' : 'allowed', invocationId: q.invocationId });
      else send({ threadKey: q.threadKey, threadId: q.threadId ?? 'id-' + q.threadKey });
    });
    const thread = await connection.thread('order:1');
    const charge = await thread.can('charge');
    const ship = await thread.can('ship');
    const start = sent.length;
    await connection.step('order:2', 'charge', () => {});
    await connection.step('order:1', 'charge', () => {});
    await connection.step({ threadId: thread.id }, 'ship', () => {});
    await thread.step('charge', () => {});
    const reports = sent.slice(start);
    assert.deepEqual(reports.map(q => q.invocationId), [undefined, charge.invocationId, ship.invocationId, undefined]);
    assert.equal(reports[1].threadKey, 'order:1');
    assert.equal(reports[1].threadId, undefined);
    assert.equal(reports[1].idempotencyKey, charge.invocationId);
    assert.equal(connection._grantsByKey.size, 0);
    const grant = await thread.can('cancelled');
    await grant.cancel();
    assert.equal(connection._grantsByKey.size, 0);
  });

  test(`${format}: an invited thread cannot replace a local grant with the same key`, async t => {
    const { connection, sent } = fixture(t, (q, send) => {
      if (q.action === 'can') send({ decision: 'allowed', invocationId: q.invocationId });
      else send({ threadKey: 'order:1', threadId: q.action === 'joinThread' ? 'partner' : 'local' });
    });
    const local = await connection.thread('order:1');
    const partner = await connection.join('invitation.for.partner');
    const first = await local.can('charge');
    const second = await partner.can('charge');
    await connection.step('order:1', 'charge', () => {});
    await partner.step('charge', () => {});
    const reports = sent.filter(q => q.action === 'recordThreadEvent');
    assert.deepEqual(reports.map(q => q.invocationId), [first.invocationId, second.invocationId]);
  });

  test(`${format}: nested callbacks return their values and buffer successes and failures`, async t => {
    const { connection, sent } = fixture(t);
    const err = new Error('secret');
    const value = await connection.step('k', 'charge', async ctx => {
      const result = await ctx.step('card', child => {
        assert.equal(child.step, undefined);
        child.addContext({ count: 3 });
        child.success({ message: 'Card valid', duration: -1 });
        return 27;
      });
      await assert.rejects(ctx.step('check', async () => { throw err; }), e => e === err);
      assert.equal(sent.length, 0);
      return result;
    });
    assert.equal(value, 27);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].status, 'success');
    const [card, check] = sent[0].subSteps;
    assert.equal(card.name, 'card');
    assert.equal(card.status, 'success');
    assert.equal(card.payload.message, 'Card valid');
    assert.deepEqual(card.payload.context, { count: '3' });
    assert.ok(card.payload.duration >= 0);
    assert.equal(check.status, 'failed');
    assert.equal(check.payload.message, 'Operation errored');
    assert.equal(JSON.stringify(sent).includes(err.message), false);
  });

  test(`${format}: a detached sub-step cannot change a finished parent`, async t => {
    const { connection, sent } = fixture(t);
    let release, child;
    const pending = new Promise(resolve => { release = resolve; });
    await connection.step('k', 'parent', ctx => {
      child = ctx.step('late', () => pending);
    });
    release(123);
    assert.equal(await child, 123);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].subSteps, undefined);
  });

  test(`${format}: a throw or rejection supersedes success and preserves custom failure text`, async t => {
    const { connection, sent } = fixture(t);
    const err = new Error('secret');
    await assert.rejects(connection.step('k', 'charge', ctx => {
      ctx.success('premature');
      throw err;
    }), e => e === err);
    await assert.rejects(connection.step('k', 'charge', async ctx => {
      ctx.failed('Gateway unavailable');
      await ctx.step('gateway', () => { throw err; });
    }), e => e === err);
    assert.deepEqual(sent.map(q => q.status), ['error', 'error']);
    assert.equal(sent[0].threadify_metadata.message, 'Operation errored');
    assert.equal(sent[1].threadify_metadata.message, 'Gateway unavailable');
    assert.equal(sent[1].subSteps[0].status, 'failed');
    assert.equal(JSON.stringify(sent).includes(err.message), false);
  });

  test(`${format}: duplicates produce a typed report while preserving the callback value`, async t => {
    const { connection } = fixture(t, (q, send) => send({ status: 'error', message: 'Step with this signature already recorded', isDuplicate: true, threadId: 'thread-1', threadKey: q.threadKey }));
    const { result } = await connection.step('k', 'charge', ctx => ctx);
    assert.equal(result.duplicate, true);
    assert.equal(result.threadId, 'thread-1');
  });

  test(`${format}: step returns validation when waitFor is set`, async t => {
    const { connection, sent } = fixture(t, (q, send) => send({ threadId: 't', threadKey: q.threadKey, stepId: 'e1', validation: { decision: 'passed', stepId: 'e1', threadId: 't', stepName: 'charge' } }));
    const { result } = await connection.step('k', 'charge', ctx => { ctx.waitFor({ timeout: 2000 }); return ctx; });
    assert.equal(sent[0].waitFor, true);
    assert.equal(sent[0].timeoutMs, 2000);
    assert.equal(result.validation.decision, 'passed');
  });

  test(`${format}: report errors never replay work, fall back, or replace a thrown value`, async t => {
    const { connection, sent } = fixture(t, (q, send) => send({ status: 'error', message: q.threadKey === 'old' ? 'Thread ID is required' : 'Cannot add steps to completed thread' }));
    let calls = 0;
    await assert.rejects(connection.step('done', 'x', () => ++calls), e => /completed thread/.test(e.message) && e.threadKey === 'done' && typeof e.idempotencyKey === 'string');
    await assert.rejects(connection.step('old', 'x', () => ++calls), { code: 'THREADIFY_UNSUPPORTED_ENGINE' });
    assert.equal(calls, 2);
    assert.deepEqual(sent.map(q => q.status), ['success', 'success']);
    const err = new Error('business logic');
    await assert.rejects(connection.step('done', 'x', () => { throw err; }), e => e === err && /completed thread/.test(e.reportError.message));
    await assert.rejects(connection.step('done', 'x', () => { throw 123; }), e => e === 123);
    assert.equal(sent.length, 4);
    assert.ok(sent.every(q => q.action === 'recordThreadEvent'));
  });

  test(`${format}: no manual step API or invalid inputs`, async t => {
    const { connection, sent } = fixture(t);
    assert.equal(connection.record, undefined);
    const fail = () => assert.fail('must not invoke');
    for (const key of [undefined, '', ' ', 42, 'é'.repeat(513), { threadId: ' ' }, { threadId: 'abc', threadKey: 'k' }]) {
      await assert.rejects(connection.step(key, 's', fail), TypeError);
    }
    for (const name of [undefined, '', ' ']) await assert.rejects(connection.step('k', name, fail), TypeError);
    await assert.rejects(connection.step('k', 's', { status: 'failed' }), TypeError);
    await assert.rejects(connection.step('k', 's', fail, {}), TypeError);
    await assert.rejects(connection.step('k', 's', ctx => ctx.thread({ rulebookName: 'x' })), /Unknown thread option/);
    await assert.rejects(connection.step('k', 's', ctx => ctx.thread({ refs: { a: 1 } })), TypeError);
    await assert.rejects(connection.step({ threadId: 'id' }, 's', ctx => ctx.thread({ label: 'x' })), TypeError);
    connection.isConnected = false;
    await assert.rejects(connection.step('k', 's', fail), /Not connected/);
    assert.equal(sent.length, 0);
  });

  test(`${format}: close lets an in-flight thread() and its follow-up step finish first`, async t => {
    // The original bug: close() arrived between the thread reply and the step.
    const { connection, sent } = fixture(t, (q, send) => send(q.action === 'thread' ? { threadId: 't1', threadKey: q.threadKey } : {}));
    const reported = (async () => {
      const thread = await connection.thread('minion-focus:start');
      await thread.step('start', () => {});
    })();
    await connection.close();
    await reported;
    assert.deepEqual(sent.map(q => q.action), ['thread', 'recordThreadEvent', 'closeConnection']);
  });

  test(`${format}: close drains a callback before its first send, within the requested timeout`, async t => {
    const { connection, sent } = fixture(t);
    const pending = connection.step('order:42', 'charge', async () => {
      await delay(20);
      assert.equal(sent.length, 0);
      return 'paid';
    });
    await connection.close({ timeout: 500 });
    assert.equal(await pending, 'paid');
    assert.deepEqual(sent.map(q => q.action), ['recordThreadEvent', 'closeConnection']);
  });

  test(`${format}: a stalled callback cannot keep close open indefinitely`, async t => {
    const { connection, sent } = fixture(t);
    let release;
    const pending = connection.step('k', 'charge', () => new Promise(resolve => { release = resolve; }));
    await connection.close({ timeout: 10 });
    release();
    await assert.rejects(pending, { code: 'THREADIFY_CONNECTION_CLOSED' });
    assert.deepEqual(sent.map(q => q.action), ['closeConnection']);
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
