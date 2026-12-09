import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ThreadifySpanExporter, mark } from '../src/OtelSpanExporter.js';
import { mark as markFromIndex } from '../src/index.js';

const span = (attributes = {}, traceId = 'a'.repeat(32), resource = {}) => ({
  name: 'tool.call', attributes, resource: { attributes: resource },
  spanContext: () => ({ traceId, spanId: '1'.repeat(16) }), events: [], status: { code: 1 }
});
function fixture(options) {
  const calls = { starts: [], joins: [], steps: [], completions: [], refs: [] };
  const thread = {
    threadId: 't-1',
    step(name) {
      const event = { name }; calls.steps.push(event);
      return { event, subSteps: [], idempotencyKey(key) { event.key = key; }, addContext(ctx) { event.context = ctx; }, async success() {}, async failed() {} };
    },
    addRefs(refs) { calls.refs.push(refs); },
    async complete() { calls.completions.push('complete'); }, async cancel() { calls.completions.push('cancel'); }
  };
  const connection = { isConnected: true, serviceName: 'worker', _debugLog() {}, async getThreadByRef() { return null; }, async start(...args) { calls.starts.push(args); return thread; }, async thread(...args) { calls.starts.push(args); return thread; }, async join(...args) { calls.joins.push(args); return thread; } };
  return { exporter: new ThreadifySpanExporter(connection, options), calls, connection, thread };
}

test('reference precedence, resource fallback and workflow opt-out', () => {
  const { exporter } = fixture();
  assert.equal(exporter._threadKey(span({ 'workflow.run_id': 'run' })), 'run');
  assert.equal(exporter._threadKey(span({ 'threadify.thread_key': 'session', 'workflow.run_id': 'run' })), 'session');
  assert.equal(exporter._threadKey(span({}, undefined, { 'threadify.thread_key': 'resource-session' })), 'resource-session');
  assert.throws(() => exporter._threadKey(span({ 'threadify.thread_key': ' ' })), /non-empty/);
  assert.equal(exporter._threadKey(span({}, undefined, { 'workflow.run_id': 'resource' })), 'resource');
  assert.equal(exporter._threadKey(span({ 'threadify.thread_key': ' explicit ', 'workflow.run_id': 'run' })), 'explicit');
  assert.equal(exporter._threadKey(span({ 'threadify.thread_id': 'internal', 'workflow.run_id': 42 })), null);
  const disabled = fixture({ useWorkflowRunId: false }).exporter;
  assert.equal(disabled._threadKey(span({ 'workflow.run_id': 'run' })), null);
  assert.equal(disabled._threadKey(span({ 'threadify.thread_key': 'explicit' })), 'explicit');
  assert.throws(() => exporter._threadKey(span({ 'workflow.run_id': 42 })), /must be a string/);
  assert.throws(() => exporter._threadKey(span({ 'threadify.thread_key': 'é'.repeat(513) })), /1024 bytes/);
  assert.throws(() => fixture({ useWorkflowRunId: 'false' }), /boolean/);
});

test('shared roots stay open, keep per-span identity and revalidate contracts', async () => {
  const { exporter, calls } = fixture();
  await exporter._processSpan(span({ 'workflow.run_id': 'run', 'threadify.contract': 'a', 'threadify.ref.threadify.thread_key': 'spoof' }));
  await exporter._processSpan(span({ 'workflow.run_id': 'run', 'threadify.contract': 'b' }, 'b'.repeat(32)));
  assert.equal(calls.starts.length, 2);
  assert.equal(calls.starts[0][0], 'run');
  assert.equal(calls.starts[1][1].contract, 'b');
  assert.notEqual(calls.steps[0].key, calls.steps[1].key);
  assert.equal(calls.steps[0].context['otel.trace_id'], 'a'.repeat(32));
  assert.equal(calls.refs[0]['otel_trace_id'], undefined);
  assert.equal(calls.refs[0]['threadify.thread_key'], undefined);
  assert.deepEqual(calls.completions, []);
  await exporter._processSpan(span({ 'workflow.run_id': 'run', 'threadify.run.complete': true }, 'c'.repeat(32)));
  assert.deepEqual(calls.completions, ['complete']);
});

test('concurrent exports resolve keyed threads and report failed resolution', async () => {
  const { exporter, connection } = fixture();
  let running = 0, max = 0;
  const original = connection.thread;
  connection.thread = async (...args) => {
    max = Math.max(max, ++running);
    await new Promise(resolve => setTimeout(resolve, 5));
    running--;
    return original(...args);
  };
  const result = await new Promise(resolve => exporter.export(Array.from({ length: 8 }, (_, i) => span({ 'workflow.run_id': String(i) }, String(i).repeat(32))), resolve));
  assert.equal(result.code, 0);
  assert(max > 1, 'keyed requests can run concurrently with request IDs');
  connection.thread = async () => { throw new Error('contract conflicts'); };
  const failed = await new Promise(resolve => exporter.export([span({ 'workflow.run_id': 'run' })], resolve));
  assert.equal(failed.code, 1);
  assert.match(failed.error.message, /contract conflicts/);
});

test('later spans remember the trace reference without closing the shared thread', async () => {
 const { exporter, calls } = fixture();
 await exporter._processSpan(span({ 'workflow.run_id': 'run' }));
 await exporter._processSpan(span({}));
 assert.equal(calls.starts[1][0], 'run');
 assert.deepEqual(calls.completions, []);
});

test('trace-only fallback delegates identity to the same Engine resolver', async () => {
 const { exporter, calls } = fixture({ useWorkflowRunId: false });
 await exporter._processSpan(span({ 'workflow.run_id': 'ignored' }));
 assert.deepEqual(calls.starts[0][2].refs, { otel_trace_id: 'a'.repeat(32) });
});


test('canonical keys use connection.thread and keep directives out of step context', async () => {
 const { exporter, calls } = fixture();
 await exporter._processSpan(span({ 'threadify.thread_key': 'session', 'threadify.ref.threadify.thread_key': 'spoof', 'threadify.contract': 'agent:3', 'threadify.role': 'processor' }));
 assert.equal(calls.starts[0][0], 'session');
 assert.equal(calls.starts[0][1].contract, 'agent:3');
 assert.equal(calls.starts[0][1].role, 'processor');
 assert.equal(calls.starts[0][1].refs.otel_trace_id, 'a'.repeat(32));
 assert.equal(calls.steps[0].context['threadify.thread_key'], undefined);
 assert.equal(calls.refs[0]['threadify.thread_key'], undefined);
 assert.deepEqual(calls.completions, []);
 await exporter._processSpan(span({ 'threadify.thread_key': 'session' }, 'b'.repeat(32)));
 assert.equal(calls.starts[1][1].contract, undefined);
});

test('contracted resumed threads are completed by contract rules', async () => {
 const { exporter, calls, connection } = fixture();
 const original = connection.thread;
 connection.thread = async (...args) => Object.assign(await original(...args), { contractName: 'agent' });
 await exporter._processSpan(span({ 'threadify.thread_key': 'session', 'threadify.run.complete': true }));
 assert.deepEqual(calls.completions, []);
});

test('server-resolved keys prevent trace-only roots from closing a shared thread', async () => {
 const { exporter, calls, connection } = fixture();
 const original = connection.start;
 connection.start = async (...args) => Object.assign(await original(...args), { threadKey: 'session' });
 await exporter._processSpan(span({}));
 assert.equal(exporter._threadKey(span({})), 'session');
 assert.deepEqual(calls.completions, []);
});

test('completion waits until all spans in the export have been recorded', async () => {
 const { exporter, connection } = fixture();
 const recorded = [];
 let completed = false;
 connection.thread = async () => ({
  threadId: 'session-thread', async addRefs() {},
  step(name) { return { event: {}, subSteps: [], idempotencyKey() {}, addContext() {}, async success() {
   if (name === 'child') await new Promise(resolve => setTimeout(resolve, 20));
   assert.equal(completed, false, 'no steps may arrive after completion');
   recorded.push(name);
  } }; },
  async complete() { assert.equal(recorded.length, 2); completed = true; }
 });
 const root = span({ 'threadify.thread_key': 'session', 'threadify.run.complete': true });
 const child = { ...span({ 'threadify.thread_key': 'session' }, 'b'.repeat(32)), name: 'child' };
 const result = await new Promise(resolve => exporter.export([root, child], resolve));
 assert.equal(result.code, 0, result.error?.message);
 assert.equal(completed, true);
});

test('threadify.thread_token joins via token (trimmed), skips threadKey and root auto-complete, and stays out of context', async () => {
 const { exporter, calls } = fixture();
 const token = 'eyJhbGciOiJIUzI1NiJ9.eyJ0aHJlYWRJZCI6InQtMSJ9.sig';

 assert.equal(exporter._threadKey(span({ 'threadify.thread_token': token, 'workflow.run_id': 'run' })), null);
 assert.equal(exporter._threadKey(span({ 'workflow.run_id': 'run' }, undefined, { 'threadify.thread_token': token })), null);

 await exporter._processSpan(span({
  'threadify.thread_token': `  ${token}  `,
  'threadify.thread_id': 't-1',
  'threadify.thread_key': 'should-not-use-key',
  'custom.attr': 'ok'
 }));
 assert.deepEqual(calls.joins, [[token]]);
 assert.deepEqual(calls.starts, []);
 assert.deepEqual(calls.completions, []);
 assert.equal(calls.steps[0].context['threadify.thread_token'], undefined);
 assert.equal(calls.steps[0].context['custom.attr'], 'ok');

 // Resource-level thread_token also joins and skips auto-complete
 await exporter._processSpan(span({}, 'd'.repeat(32), { 'threadify.thread_token': ` ${token}\n` }));
 assert.deepEqual(calls.joins, [[token], [token]]);
 assert.deepEqual(calls.starts, []);
 assert.deepEqual(calls.completions, []);
});

test('root span without token attribute on a token-joined or id-joined trace never auto-completes', async () => {
 const { exporter, calls } = fixture();
 const token = 'eyJhbGciOiJIUzI1NiJ9.eyJ0aHJlYWRJZCI6InQtMSJ9.sig';
 const traceA = '1'.repeat(32);
 const traceB = '2'.repeat(32);

 // Child span joins via token; root span on same trace lacks token attribute.
 const childTokenSpan = { ...span({ 'threadify.thread_token': token }, traceA), parentSpanId: 'parent1234567890' };
 const rootAfterToken = span({}, traceA);
 await exporter._processSpan(childTokenSpan);
 await exporter._processSpan(rootAfterToken);
 assert.deepEqual(calls.joins, [[token]]);
 assert.deepEqual(calls.completions, []);

 // Child span joins via thread_id; root span on same trace lacks thread_id attribute.
 const childIdSpan = { ...span({ 'threadify.thread_id': 't-1' }, traceB), parentSpanId: 'parent1234567890' };
 const rootAfterId = span({}, traceB);
 await exporter._processSpan(childIdSpan);
 await exporter._processSpan(rootAfterId);
 assert.deepEqual(calls.joins, [[token], ['t-1', 'participant']]);
 assert.deepEqual(calls.completions, []);
});

test('conflicting threadify.thread_token and threadify.thread_id rejects without poisoning trace cache', async () => {
 const { exporter, calls } = fixture();
 const token = 'eyJhbGciOiJIUzI1NiJ9.eyJ0aHJlYWRJZCI6InQtMSJ9.sig';
 const traceId = '3'.repeat(32);

 await assert.rejects(
  exporter._processSpan(span({ 'threadify.thread_token': token, 'threadify.thread_id': 'different-thread' }, traceId)),
  /threadify\.thread_token conflicts with threadify\.thread_id/
 );
 assert.equal(exporter.traceThreadMap.has(traceId), false);
 assert.equal(exporter.explicitTargetTraces.has(traceId), false);

 // Subsequent valid span on the same trace succeeds.
 await exporter._processSpan(span({ 'threadify.thread_token': token }, traceId));
 assert.equal(calls.joins.length, 2);
});

test('failed start and failed thread_id join clean trace cache for retries', async () => {
 const { exporter, connection, thread } = fixture();
 const traceStart = '4'.repeat(32);
 const traceJoin = '5'.repeat(32);

 let startAttempts = 0;
 connection.start = async () => {
  startAttempts++;
  if (startAttempts === 1) throw new Error('transient start error');
  return thread;
 };
 await assert.rejects(exporter._processSpan(span({}, traceStart)), /transient start error/);
 assert.equal(exporter.traceThreadMap.has(traceStart), false);
 await exporter._processSpan(span({}, traceStart));
 assert.equal(startAttempts, 2);

 let joinAttempts = 0;
 connection.join = async () => {
  joinAttempts++;
  if (joinAttempts === 1) throw new Error('transient join error');
  return thread;
 };
 await assert.rejects(exporter._processSpan(span({ 'threadify.thread_id': 't-1' }, traceJoin)), /transient join error/);
 assert.equal(exporter.traceThreadMap.has(traceJoin), false);
 assert.equal(exporter.explicitTargetTraces.has(traceJoin), false);
 await exporter._processSpan(span({ 'threadify.thread_id': 't-1' }, traceJoin));
 assert.equal(joinAttempts, 2);
});

test('TTL expiry checks entry identity so refreshed cache entries are never deleted by older timers', async (t) => {
 t.mock.timers.enable({ apis: ['setTimeout'] });
 const { exporter } = fixture();
 exporter._cacheTtlMs = 100;
 const traceId = '6'.repeat(32);

 const first = await exporter._getOrCacheTraceThread(traceId, async () => ({ threadId: 't-1' }), { explicit: true });
 assert.equal(first.threadId, 't-1');

 t.mock.timers.tick(60);
 // Replace with a refreshed entry before the first timer fires.
 exporter.traceThreadMap.delete(traceId);
 const second = await exporter._getOrCacheTraceThread(traceId, async () => ({ threadId: 't-2' }), { explicit: true });
 assert.equal(second.threadId, 't-2');

 // First timer fires at t=100; second entry must survive until t=160.
 t.mock.timers.tick(50);
 assert.equal(exporter.traceThreadMap.has(traceId), true);
 assert.equal(exporter.explicitTargetTraces.has(traceId), true);

 t.mock.timers.tick(60);
 assert.equal(exporter.traceThreadMap.has(traceId), false);
 assert.equal(exporter.explicitTargetTraces.has(traceId), false);
});

test('mark sets step name, optional threadKey, and threadify.context.* attributes', () => {
 assert.equal(mark, markFromIndex);
 const recorded = {};
 const fakeSpan = { setAttribute(k, v) { recorded[k] = v; } };

 const ret = mark(fakeSpan, 'charge_card', {
  threadKey: 'order:42',
  context: { amount: 50, currency: 'USD', retry: false, meta: { gateway: 'stripe' }, empty: undefined },
 });
 assert.equal(ret, fakeSpan);
 assert.deepEqual(recorded, {
  'threadify.step_name': 'charge_card',
  'threadify.thread_key': 'order:42',
  'threadify.context.amount': 50,
  'threadify.context.currency': 'USD',
  'threadify.context.retry': false,
  'threadify.context.meta': '{"gateway":"stripe"}',
 });

 // Safely handles null/no-op spans.
 assert.equal(mark(null, 'step'), null);
 // Validates non-empty stepName and threadKey.
 assert.throws(() => mark(fakeSpan, '  '), TypeError);
 assert.throws(() => mark(fakeSpan, 'ok', { threadKey: '' }), TypeError);
});
