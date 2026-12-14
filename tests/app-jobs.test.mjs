import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { Threadify, step, NonRetryableError } from '../src/index.js';
import { _resetJobsForTesting } from '../src/Jobs.js';

function startMockEngine(onMessage) {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ port: 0, path: '/threads' });
    let clientWs = null;
    wss.on('connection', (ws) => {
      clientWs = ws;
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.action === 'connect') {
          ws.send(JSON.stringify({ action: 'connect', status: 'success', ownerId: 'u-1', companyId: 'co-1' }));
          return;
        }
        if (msg.action === 'closeConnection') {
          ws.send(JSON.stringify({ action: 'closeConnection', status: 'success' }));
          return;
        }
        onMessage(ws, msg);
      });
    });
    wss.on('listening', () => {
      const { port } = wss.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        getClient: () => clientWs,
        close: () => new Promise((r) => wss.close(() => r())),
      });
    });
  });
}

test('a trigger-only definition requires triggerOnly: true', () => {
  _resetJobsForTesting();
  assert.throws(() => step('send_receipt', () => {}), /triggerOnly/);
  assert.throws(() => step('send_receipt', () => {}, { triggerOnly: false }), /triggerOnly/);
});

test('a dispatched step saves its own result once and replays it after a lost completion', { timeout: 5000 }, async t => {
  _resetJobsForTesting();
  const saves = [];
  let calls = 0;
  let resolveAttempt;
  const engine = await startMockEngine((ws, msg) => {
    const reply = { action: msg.action, status: 'success', requestId: msg.requestId };
    if (msg.action === 'job_step_load') {
      assert.equal(msg.seq, 0);
      assert.equal(msg.stepName, msg.runId);
      reply.hit = saves.length > 0 && msg.runId === 'send_receipt';
      if (reply.hit) reply.result = saves[0].result;
    }
    if (msg.action === 'job_step_save') saves.push(msg);
    ws.send(JSON.stringify(reply));
    if (['job_complete', 'job_fail'].includes(msg.action)) resolveAttempt(msg);
  });
  const receipt = step('send_receipt', ctx => {
    calls++;
    ctx.addContext({ order: ctx.input.order });
    ctx.success('Receipt sent');
    return { id: 42 };
  }, { triggerOnly: true });
  const declined = step('declined', ctx => ctx.failed('Declined'), { triggerOnly: true });
  const conn = await Threadify.connect(engine.url, 'k', 'orders', { steps: [receipt, declined] });
  t.after(async () => { await conn.close(); await engine.close(); });
  assert.equal(calls, 0);
  async function dispatch(name, attempt) {
    const done = new Promise(resolve => { resolveAttempt = resolve; });
    engine.getClient().send(JSON.stringify({
      action: 'job_run', runId: name, job: name, leaseToken: `lease-${attempt}`,
      attempt, input: { order: 'o1' },
    }));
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

test('trigger-only step registers, skips checkpointed steps on replay, saves new steps, and returns output', async () => {
  _resetJobsForTesting();
  const seen = [];
  let completedMsg = null;

  const engine = await startMockEngine((ws, msg) => {
    seen.push(msg);
    if (msg.action === 'register_jobs') {
      ws.send(JSON.stringify({ action: 'register_jobs', status: 'success', requestId: msg.requestId, jobs: msg.jobs.map((j) => j.name) }));
      return;
    }
    if (msg.action === 'job_step_load') {
      // Simulate the first inner step already checkpointed from an earlier attempt!
      const hit = msg.seq === 1;
      ws.send(JSON.stringify({
        action: 'job_step_load',
        status: 'success',
        requestId: msg.requestId,
        runId: msg.runId,
        hit,
        result: hit ? { id: 'res-replayed', ok: true } : undefined,
      }));
      return;
    }
    if (msg.action === 'job_step_save') {
      ws.send(JSON.stringify({ action: 'job_step_save', status: 'success', requestId: msg.requestId, runId: msg.runId }));
      return;
    }
    if (msg.action === 'job_complete') {
      completedMsg = msg;
      ws.send(JSON.stringify({ action: 'job_complete', status: 'success', requestId: msg.requestId, runId: msg.runId }));
    }
  });

  let step1Ran = false;
  let step2Ran = false;
  const fulfill = step('fulfill_paid_order', async ctx => {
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
  }, {
    triggerOnly: true,
    description: 'Reserve stock and dispatch',
    version: '3',
    timeout: '5m',
    retries: { attempts: 4, backoff: '10s' },
  });

  const conn = await Threadify.connect(engine.url, 'test-key', 'order-service', {
    steps: [fulfill],
    stepConcurrency: 5,
  });

  const regMsg = seen.find((m) => m.action === 'register_jobs');
  assert.ok(regMsg);
  assert.equal(regMsg.concurrency, 5);
  assert.equal(regMsg.jobs[0].timeoutMs, 300000);
  assert.equal(regMsg.jobs[0].retryAttempts, 4);
  assert.equal(regMsg.jobs[0].retryBackoffMs, 10000);

  engine.getClient().send(JSON.stringify({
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
  }));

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

test('NonRetryableError sends retryable=false and graceful close sends job_release', async () => {
  _resetJobsForTesting();
  let failMsg = null;
  let releaseMsg = null;

  const engine = await startMockEngine((ws, msg) => {
    if (msg.action === 'register_jobs') {
      ws.send(JSON.stringify({ action: 'register_jobs', status: 'success', requestId: msg.requestId, jobs: msg.jobs.map((j) => j.name) }));
      return;
    }
    if (msg.action === 'job_step_load') {
      ws.send(JSON.stringify({ action: msg.action, status: 'success', requestId: msg.requestId, hit: false }));
      return;
    }
    if (msg.action === 'job_fail') {
      failMsg = msg;
      ws.send(JSON.stringify({ action: 'job_fail', status: 'success', requestId: msg.requestId, runId: msg.runId }));
      return;
    }
    if (msg.action === 'job_release') {
      releaseMsg = msg;
      ws.send(JSON.stringify({ action: 'job_release', status: 'success', requestId: msg.requestId, runId: msg.runId }));
    }
  });

  const nonRetryJob = step('out_of_stock', async () => {
    throw new NonRetryableError('Out of stock');
  }, { triggerOnly: true });
  const slowJob = step('slow_worker', async () => {
    await new Promise((r) => setTimeout(r, 2000));
  }, { triggerOnly: true });

  const conn = await Threadify.connect(engine.url, 'test-key', 'order-service', {
    steps: [nonRetryJob, slowJob],
    stepConcurrency: 4,
  });

  engine.getClient().send(JSON.stringify({
    action: 'job_run',
    runId: 'run-fail',
    leaseToken: 'tok-f',
    job: 'out_of_stock',
    version: '1',
    attempt: 1,
    input: {},
    trigger: {},
    thread: {},
  }));

  engine.getClient().send(JSON.stringify({
    action: 'job_run',
    runId: 'run-slow',
    leaseToken: 'tok-s',
    job: 'slow_worker',
    version: '1',
    attempt: 1,
    input: {},
    trigger: {},
    thread: {},
  }));

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(failMsg?.retryable, false);
  assert.equal(failMsg?.error, 'Out of stock');

  // Close with a short grace period -> slow_worker is released without burning an attempt.
  await conn.close({ timeout: 50 });
  assert.equal(releaseMsg?.runId, 'run-slow');
  assert.equal(releaseMsg?.leaseToken, 'tok-s');

  await engine.close();
});

test('duplicate step names throw and registration clash rejects connect()', async () => {
  _resetJobsForTesting();
  step('unique_job', () => {}, { triggerOnly: true });
  assert.throws(() => step('unique_job', () => {}, { triggerOnly: true }), /Duplicate step name/);

  _resetJobsForTesting();
  const conflictJob = step('clashing_job', () => {}, { triggerOnly: true });
  const engine = await startMockEngine((ws, msg) => {
    if (msg.action === 'register_jobs') {
      ws.send(JSON.stringify({
        action: 'register_jobs',
        status: 'error',
        code: 'job_name_conflict',
        requestId: msg.requestId,
        message: 'job "clashing_job" is already defined as a hosted job',
      }));
    }
  });

  await assert.rejects(
    () => Threadify.connect(engine.url, 'test-key', 'order-service', { steps: [conflictJob] }),
    /already defined as a hosted job/
  );

  await engine.close();
});

test('CommonJS build exports step and NonRetryableError', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const cjs = req('../dist/index.cjs');
  assert.equal(typeof cjs.step, 'function');
  assert.equal(typeof cjs.NonRetryableError, 'function');
  const err = new cjs.NonRetryableError('boom');
  assert.equal(err.name, 'NonRetryableError');
  assert.equal(err.nonRetryable, true);
});
