import test from 'node:test';
import assert from 'node:assert/strict';
import { Server, ServerCredentials, Metadata } from '@grpc/grpc-js';
import { Threadify, triggeredStep, NonRetryableError } from '../src/index.js';
import { _resetJobsForTesting } from '../src/Jobs.js';
import { ThreadifyService, OperationResponse } from '../src/generated/threadify/v1/sdk.js';

const actions = {
  Connect: 'connect', CloseConnection: 'closeConnection', Heartbeat: 'heartbeat',
  RegisterJobs: 'register_jobs', JobHeartbeat: 'job_heartbeat',
  JobStepLoad: 'job_step_load', JobStepSave: 'job_step_save',
  JobComplete: 'job_complete', JobFail: 'job_fail', JobRelease: 'job_release',
};

const toResponse = (payload = {}, extra = {}) =>
  OperationResponse.fromJson(JSON.parse(JSON.stringify({
    status: payload.status || 'success',
    ...(payload.code ? { code: payload.code } : {}),
    ...(payload.message ? { message: payload.message } : {}),
    data: payload,
    ...extra,
  })));

async function startMockEngine(t, onMessage) {
  const server = new Server();
  const watchStreams = new Set();
  let watchStream = null;
  const definition = {};
  const implementation = {};
  for (const method of ThreadifyService.methods) {
    definition[method.name] = {
      path: `/${ThreadifyService.typeName}/${method.name}`,
      requestStream: false,
      responseStream: !!method.serverStreaming,
      requestSerialize: value => Buffer.from(method.I.toBinary(value)),
      requestDeserialize: value => method.I.fromBinary(value),
      responseSerialize: value => Buffer.from(method.O.toBinary(value)),
      responseDeserialize: value => method.O.fromBinary(value),
    };
    implementation[method.name] = (call, callback) => {
      if (method.name === 'Watch') {
        watchStream = call;
        watchStreams.add(call);
        call.on('cancelled', () => watchStreams.delete(call));
        call.sendMetadata(new Metadata());
        call.write(toResponse({ action: 'ready', status: 'success' }));
        return;
      }
      if (method.name === 'Connect') {
        callback(null, toResponse({ action: 'connect', status: 'success', ownerId: 'u-1', companyId: 'co-1' }, { sessionId: 'jobs-session' }));
        return;
      }
      if (method.name === 'CloseConnection') {
        callback(null, toResponse({ action: 'closeConnection', status: 'success' }));
        return;
      }
      const msg = { action: actions[method.name] || method.name, ...method.I.toJson(call.request, { emitDefaultValues: true }) };
      onMessage((reply) => callback(null, toResponse(reply)), msg);
    };
  }
  server.addService(definition, implementation);
  const port = await new Promise((resolve, reject) =>
    server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (err, boundPort) => err ? reject(err) : resolve(boundPort))
  );
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const stream of watchStreams) {
      try { stream.end(); } catch { /* ignore */ }
    }
    watchStreams.clear();
    server.forceShutdown();
  };
  t.after(close);
  return {
    url: `http://127.0.0.1:${port}`,
    push: (packet) => watchStream.write(toResponse(packet)),
    close,
  };
}

test('triggeredStep requires a name and run callback', () => {
  _resetJobsForTesting();
  assert.throws(() => triggeredStep('send_receipt'), /triggeredStep/);
  assert.throws(() => triggeredStep('send_receipt', {}), /triggeredStep/);
  assert.throws(() => triggeredStep('send_receipt', () => {}), /triggeredStep/);
});

test('a dispatched step saves its own result once and replays it after a lost completion', { timeout: 5000 }, async t => {
  _resetJobsForTesting();
  const saves = [];
  let calls = 0;
  let resolveAttempt;
  const engine = await startMockEngine(t, (replyWith, msg) => {
    const reply = { action: msg.action, status: 'success', requestId: msg.requestId };
    if (msg.action === 'job_step_load') {
      assert.equal(msg.seq, 0);
      assert.equal(msg.stepName, msg.runId);
      reply.hit = saves.length > 0 && msg.runId === 'send_receipt';
      if (reply.hit) reply.result = saves[0].result;
    }
    if (msg.action === 'job_step_save') saves.push(msg);
    replyWith(reply);
    if (['job_complete', 'job_fail'].includes(msg.action)) resolveAttempt(msg);
  });
  const receipt = triggeredStep('send_receipt', {
    run: ctx => {
      calls++;
      ctx.addContext({ order: ctx.input.order });
      ctx.success('Receipt sent');
      return { id: 42 };
    },
  });
  const declined = triggeredStep('declined', { run: ctx => ctx.failed('Declined') });
  const conn = await Threadify.connect(engine.url, 'k', 'orders', { steps: [receipt, declined] });
  t.after(async () => { await conn.close(); await engine.close(); });
  assert.equal(calls, 0);
  async function dispatch(name, attempt) {
    const done = new Promise(resolve => { resolveAttempt = resolve; });
    engine.push({
      action: 'job_run', runId: name, job: name, leaseToken: `lease-${attempt}`,
      attempt, input: { order: 'o1' },
    });
    const message = await done;
    await conn._jobRunner._inFlight.get(name)?.promise;
    return message;
  }
  assert.deepEqual((await dispatch(receipt.name, 1)).result, { id: 42 });
  assert.deepEqual((await dispatch(receipt.name, 2)).result, { id: 42 });
  assert.equal(calls, 1);
  const failure = await dispatch(declined.name, 1);
  assert.equal(failure.retryable, false);
  assert.equal(failure.error, 'Declined');
  assert.equal(saves.length, 1);
  assert.equal(saves[0].stepName, receipt.name);
  assert.deepEqual(saves[0].context, { order: 'o1', message: 'Receipt sent' });
});

test('trigger-only step registers, skips checkpointed steps on replay, saves new steps, and returns output', async t => {
  _resetJobsForTesting();
  const seen = [];
  let completedMsg = null;

  const engine = await startMockEngine(t, (replyWith, msg) => {
    seen.push(msg);
    if (msg.action === 'register_jobs') {
      replyWith({ action: 'register_jobs', status: 'success', requestId: msg.requestId, jobs: msg.jobs.map((j) => j.name) });
      return;
    }
    if (msg.action === 'job_step_load') {
      // Simulate the first inner step already checkpointed from an earlier attempt!
      const hit = msg.seq === 1;
      replyWith({
        action: 'job_step_load',
        status: 'success',
        requestId: msg.requestId,
        runId: msg.runId,
        hit,
        result: hit ? { id: 'res-replayed', ok: true } : undefined,
      });
      return;
    }
    if (msg.action === 'job_step_save') {
      replyWith({ action: 'job_step_save', status: 'success', requestId: msg.requestId, runId: msg.runId });
      return;
    }
    if (msg.action === 'job_complete') {
      completedMsg = msg;
      replyWith({ action: 'job_complete', status: 'success', requestId: msg.requestId, runId: msg.runId });
    }
  });

  let step1Ran = false;
  let step2Ran = false;
  const fulfill = triggeredStep('fulfill_paid_order', {
    description: 'Reserve stock and dispatch',
    version: '3',
    timeout: '5m',
    retries: { attempts: 4, backoff: '10s' },
    async run(ctx) {
      ctx.success('Dispatched');
      assert.equal(ctx.run.id, 'run-1');
      assert.equal(ctx.run.attempt, 2);
      assert.equal(ctx.run.version, '3');
      assert.equal(ctx.thread.has('payment_received'), true);

      const reservation = await ctx.step('inventory_reserved', () => {
        step1Ran = true;
        return { id: 'res-fresh', ok: true };
      }, { refs: (r) => ({ reservation_id: r.id }) });

      assert.equal(reservation.id, 'res-replayed');

      const shipment = await ctx.step('shipment_dispatched', () => {
        step2Ran = true;
        return { trackingNumber: 'TRK-42', reservationId: reservation.id };
      }, { privateKeys: ['reservationId'] });

      return { trackingNumber: shipment.trackingNumber };
    },
  });

  const conn = await Threadify.connect(engine.url, 'test-key', 'order-service', {
    steps: [fulfill],
    stepConcurrency: 5,
  });
  t.after(() => conn.close());

  const regMsg = seen.find((m) => m.action === 'register_jobs');
  assert.ok(regMsg);
  assert.equal(regMsg.concurrency, 5);
  assert.equal(regMsg.jobs[0].timeoutMs, 300000);
  assert.equal(regMsg.jobs[0].retryAttempts, 4);
  assert.equal(regMsg.jobs[0].retryBackoffMs, 10000);

  engine.push({
    action: 'job_run',
    runId: 'run-1',
    leaseToken: 'tok-1',
    job: 'fulfill_paid_order',
    version: '3',
    attempt: 2,
    input: { orderId: 'ORD-1', sku: 'SKU-1' },
    trigger: { rulebook: 'orders', rulebookVersion: 1, rule: 'on_paid', triggerType: 'step', eventId: 'ev-1' },
    thread: { id: 'th-1', rulebook: 'orders', status: 'active', refs: { order_id: 'ORD-1' }, tags: [], steps: [{ name: 'payment_received', status: 'success', context: {}, actor: 'svc', service: 'pay', at: '2026-12-11T00:00:00Z', retries: 0 }] },
    heartbeatIntervalMs: 5000,
  });

  await new Promise((r) => setTimeout(r, 100));
  assert.equal(step1Ran, false, 'step 1 should be skipped from checkpoint');
  assert.equal(step2Ran, true, 'step 2 should run');
  assert.deepEqual(completedMsg?.result, { trackingNumber: 'TRK-42' });

  const [saveMsg, root] = seen.filter(m => m.action === 'job_step_save');
  assert.equal(root.stepName, fulfill.name);
  assert.equal(root.seq, 0);
  assert.deepEqual(root.context, { message: 'Dispatched' });
  assert.equal(saveMsg.stepName, 'shipment_dispatched');
  assert.deepEqual(saveMsg.privateKeys, ['reservationId']);

  await conn.close();
  await engine.close();
});

test('NonRetryableError sends retryable=false and graceful close sends job_release', async t => {
  _resetJobsForTesting();
  let failMsg = null;
  let releaseMsg = null;

  const engine = await startMockEngine(t, (replyWith, msg) => {
    if (msg.action === 'register_jobs') {
      replyWith({ action: 'register_jobs', status: 'success', requestId: msg.requestId, jobs: msg.jobs.map((j) => j.name) });
      return;
    }
    if (msg.action === 'job_step_load') {
      replyWith({ action: msg.action, status: 'success', requestId: msg.requestId, hit: false });
      return;
    }
    if (msg.action === 'job_fail') {
      failMsg = msg;
      replyWith({ action: 'job_fail', status: 'success', requestId: msg.requestId, runId: msg.runId });
      return;
    }
    if (msg.action === 'job_release') {
      releaseMsg = msg;
      replyWith({ action: 'job_release', status: 'success', requestId: msg.requestId, runId: msg.runId });
    }
  });

  const nonRetryJob = triggeredStep('out_of_stock', {
    run: async () => {
      throw new NonRetryableError('Out of stock');
    },
  });
  const slowJob = triggeredStep('slow_worker', {
    run: async () => {
      await new Promise((r) => setTimeout(r, 2000));
    },
  });

  const conn = await Threadify.connect(engine.url, 'test-key', 'order-service', {
    steps: [nonRetryJob, slowJob],
    stepConcurrency: 4,
  });
  t.after(() => conn.close());

  engine.push({
    action: 'job_run',
    runId: 'run-fail',
    leaseToken: 'tok-f',
    job: 'out_of_stock',
    version: '1',
    attempt: 1,
    input: {},
    trigger: {},
    thread: {},
  });

  engine.push({
    action: 'job_run',
    runId: 'run-slow',
    leaseToken: 'tok-s',
    job: 'slow_worker',
    version: '1',
    attempt: 1,
    input: {},
    trigger: {},
    thread: {},
  });

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(failMsg?.retryable, false);
  assert.equal(failMsg?.error, 'Out of stock');

  // Close with a short grace period -> slow_worker is released without burning an attempt.
  await conn.close({ timeout: 50 });
  assert.equal(releaseMsg?.runId, 'run-slow');
  assert.equal(releaseMsg?.leaseToken, 'tok-s');

  await engine.close();
});

test('duplicate step names throw and registration clash rejects connect()', async t => {
  _resetJobsForTesting();
  triggeredStep('unique_job', { run: () => {} });
  assert.throws(() => triggeredStep('unique_job', { run: () => {} }), /Duplicate step name/);

  _resetJobsForTesting();
  const conflictJob = triggeredStep('clashing_job', { run: () => {} });
  const engine = await startMockEngine(t, (replyWith, msg) => {
    if (msg.action === 'register_jobs') {
      replyWith({
        action: 'register_jobs',
        status: 'error',
        code: 'job_name_conflict',
        requestId: msg.requestId,
        message: 'job "clashing_job" is already defined as a hosted job',
      });
    }
  });

  await assert.rejects(
    () => Threadify.connect(engine.url, 'test-key', 'order-service', { steps: [conflictJob] }),
    /already defined as a hosted job/
  );

  await engine.close();
});

test('CommonJS build exports triggeredStep and NonRetryableError', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const cjs = req('../dist/index.cjs');
  assert.equal(typeof cjs.triggeredStep, 'function');
  assert.equal(typeof cjs.step, 'undefined');
  assert.equal(typeof cjs.NonRetryableError, 'function');
  const err = new cjs.NonRetryableError('boom');
  assert.equal(err.name, 'NonRetryableError');
  assert.equal(err.nonRetryable, true);
});
