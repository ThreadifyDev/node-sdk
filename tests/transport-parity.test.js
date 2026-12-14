import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket, { WebSocketServer } from 'ws';
import { Server, ServerCredentials, Metadata } from '@grpc/grpc-js';
import { Threadify } from '../src/index.js';
import { ThreadifyBrowser } from '../src/browser.js';
import { request } from '../src/Wait.js';
import { AppJobRunner, step, NonRetryableError } from '../src/Jobs.js';
import { ThreadifyService, OperationResponse } from '../src/generated/threadify/v1/sdk.js';

const actions = {
  Connect: 'connect', CloseConnection: 'closeConnection', Heartbeat: 'heartbeat', RenewBrowserToken: 'renewBrowserToken',
  StartThread: 'startThread', RecordThreadEvent: 'recordThreadEvent', Can: 'can', WaitFor: 'waitFor', AddRefs: 'addRefs',
  CloseThread: 'threadEnd', InviteParty: 'inviteParty', JoinThread: 'joinThread', Subscribe: 'subscribe', Unsubscribe: 'unsubscribe',
  AcknowledgeNotification: 'ack_notification', RegisterJobs: 'register_jobs', JobHeartbeat: 'job_heartbeat',
  JobStepLoad: 'job_step_load', JobStepSave: 'job_step_save', JobComplete: 'job_complete', JobFail: 'job_fail', JobRelease: 'job_release'
};
// The Engine JSON bridge omits absent properties before creating Struct.
const response = data => OperationResponse.fromJson(JSON.parse(JSON.stringify({ status: data.status, data, ...(data.action === 'connect' ? { sessionId: 'parity-session' } : {}) })));
function webFrame(bytes, trailer = false) {
  const header = Buffer.alloc(5);
  header[0] = trailer ? 0x80 : 0;
  header.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([header, bytes]);
}

// All three wire protocols share this small behavioral Engine fixture. The
// tests exercise real socket serialization and public SDK calls, while the
// repository's Engine integration suite verifies authorization/persistence.
async function engine(t, transport, customize) {
  const events = new EventEmitter();
  const calls = [];
  const threads = new Map();
  let push;
  let sequence = 0;
  const process = (message, send, cancel) => {
    if (message.action === 'thread') message.action = 'startThread';
    if (message.action === 'closeThread') message.action = 'threadEnd';
    calls.push(message);
    events.emit('request', message);
    const answer = body => send({ action: message.action, status: 'success', ...(message.requestId ? { requestId: message.requestId } : {}), ...body });
    if (customize?.(message, answer, cancel)) return;
    switch (message.action) {
      case 'connect': return answer({ sessionId: 'parity-session' });
      case 'startThread': {
        let thread = threads.get(message.threadKey);
        if (!thread) {
          thread = { threadId: message.threadKey ? 'id:' + message.threadKey : `legacy-${++sequence}`, threadKey: message.threadKey,
            label: message.label || message.refs?.label || '', rulebookName: message.rulebookName || '', rulebookId: message.rulebookName ? 'rb-id' : null,
            rulebookVersion: message.rulebookName ? 3 : null, refs: message.refs || {}, tags: message.tags || [] };
          if (message.threadKey) threads.set(message.threadKey, thread);
        }
        return answer(thread);
      }
      case 'recordThreadEvent': return answer({ threadId: message.threadId || 'id:' + message.threadKey, threadKey: message.threadKey,
        stepId: `step:${message.idempotencyKey}`, ...(message.waitFor ? { validation: { decision: 'passed', stepId: `step:${message.idempotencyKey}` } } : {}) });
      case 'addRefs': return answer({ threadId: message.threadId });
      case 'inviteParty': return answer({ threadToken: `header.${message.role}.signature`, role: message.role, accessLevel: message.accessLevel, expiresAt: 1900000000 });
      case 'joinThread': return answer({ threadId: message.threadId || `invited:${message.threadToken.split('.')[1]}`, role: message.role || 'supplier', accessLevel: 'participant' });
      case 'threadEnd': return answer({ threadStatus: message.status, closedAt: '2026-12-12T00:00:00Z' });
      case 'can': return answer({ decision: message.cancel ? 'cancelled' : 'allowed', invocationId: message.invocationId, threadId: message.threadId, stepName: message.stepName });
      case 'waitFor': return answer({ decision: 'passed', threadId: message.threadId, stepId: message.stepId || 'latest', stepName: message.stepName });
      case 'register_jobs': return answer({ jobs: message.jobs.map(item => item.name) });
      case 'job_step_load': return answer({ hit: false });
      default: return answer({});
    }
  };
  let url;
  if (transport === 'grpc') {
    const server = new Server();
    const definition = {};
    const implementation = {};
    for (const method of ThreadifyService.methods) {
      definition[method.name] = {
        path: `/${ThreadifyService.typeName}/${method.name}`, requestStream: false, responseStream: !!method.serverStreaming,
        requestSerialize: value => Buffer.from(method.I.toBinary(value)), requestDeserialize: value => method.I.fromBinary(value),
        responseSerialize: value => Buffer.from(method.O.toBinary(value)), responseDeserialize: value => method.O.fromBinary(value)
      };
      implementation[method.name] = (call, callback) => {
        if (method.name === 'Watch') {
          push = packet => call.write(response(packet));
          call.sendMetadata(new Metadata());
          push({ action: 'ready', status: 'success' });
          return;
        }
        const command = { action: actions[method.name], ...method.I.toJson(call.request) };
        process(command, packet => callback(null, response(packet)), handler => call.once('cancelled', handler));
      };
    }
    server.addService(definition, implementation);
    const port = await new Promise((resolve, reject) => server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, port) => error ? reject(error) : resolve(port)));
    url = `http://127.0.0.1:${port}`;
    t.after(() => server.forceShutdown());
  } else if (transport === 'websocket') {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/threads' });
    await once(server, 'listening');
    server.on('connection', socket => {
      push = packet => socket.send(JSON.stringify(packet));
      socket.on('message', raw => process(JSON.parse(raw), push, handler => socket.once('close', handler)));
    });
    url = `http://127.0.0.1:${server.address().port}`;
    t.after(() => { for (const socket of server.clients) socket.terminate(); server.close(); });
  } else {
    const server = http.createServer(async (req, res) => {
      const method = ThreadifyService.methods.find(method => req.url === `/${ThreadifyService.typeName}/${method.name}`);
      if (!method) { res.writeHead(404).end(); return; }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      const command = { action: actions[method.name], ...method.I.toJson(method.I.fromBinary(raw.subarray(5))) };
      process(command, packet => {
        res.writeHead(200, { 'content-type': 'application/grpc-web+proto' });
        res.end(Buffer.concat([webFrame(OperationResponse.toBinary(response(packet))), webFrame(Buffer.from('grpc-status: 0\r\n'), true)]));
      }, handler => res.once('close', handler));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = `http://127.0.0.1:${server.address().port}`;
    t.after(() => { server.closeAllConnections(); server.close(); });
  }
  return {
    url, calls, push: packet => push(packet),
    waitFor: (action, predicate = () => true) => {
      const existing = calls.find(message => message.action === action && predicate(message));
      if (existing) return Promise.resolve(existing);
      return new Promise(resolve => {
        const listener = message => { if (message.action === action && predicate(message)) { events.off('request', listener); resolve(message); } };
        events.on('request', listener);
      });
    }
  };
}

async function connect(t, fixture, transport, serviceName = null) {
  const connection = await Threadify.connect(fixture.url, 'service-key', serviceName, { transport });
  t.after(() => connection.ws.close());
  return connection;
}

for (const transport of ['websocket', 'grpc']) {
  test(`${transport}: thread creation/resume, legacy start, keyed recording and complete event payloads`, { timeout: 10000 }, async t => {
    const fixture = await engine(t, transport);
    const connection = await connect(t, fixture, transport);
    const free = await connection.start();
    assert.match(free.threadId, /^legacy-/);
    const legacy = await connection.start('label', 'orders', { serviceName: 'merchant-service', refs: { external: '42' }, tags: ['legacy'] });
    assert.equal(legacy.label, 'label');
    assert.equal(legacy.rulebookName, 'orders');
    const thread = await connection.thread('order:42', { label: 'Order', rulebook: 'orders', role: 'buyer', refs: { customer: '42' }, tags: ['first'] });
    assert.equal(await connection.thread('order:42'), thread);
    assert.equal(thread.rulebookVersion, 3);
    const { result: recorded } = await thread.step('paid', ctx => {
      ctx.idempotencyKey('payment-1');
      ctx.addContext({ amount: 0, accepted: false, note: 'é漢字' });
      ctx.subStep('provider', { nested: { ids: [1, 'two', null], value: false } }, 'failed');
      ctx.success({ message: 'ok', nested: { received: true }, zero: 0 });
      ctx.waitFor();
      return ctx;
    });
    assert.equal(recorded.stepId, 'step:payment-1');
    assert.equal(recorded.validation.decision, 'passed');
    const event = fixture.calls.find(message => message.action === 'recordThreadEvent');
    assert.deepEqual(event.context, { amount: '0', accepted: 'false', note: 'é漢字' });
    assert.deepEqual(event.threadify_metadata, { message: 'ok', nested: { received: true }, zero: 0 });
    assert.deepEqual(event.subSteps[0].payload, { nested: { ids: [1, 'two', null], value: false } });
    assert.equal(event.subSteps[0].status, 'failed');
    for (const status of ['success', 'failed', 'error']) {
      const { result } = await thread.step(status, ctx => {
        ctx.idempotencyKey(status);
        ctx[status]('message');
        return ctx;
      });
      assert.equal(result.status, status);
      assert.equal(result.stepId, `step:${status}`);
    }
    const { result } = await connection.step('keyed', 'first', async ctx => {
      ctx.idempotencyKey('keyed-id');
      ctx.addContext({ value: 1 });
      ctx.thread({ label: 'Keyed', rulebook: 'flow', role: 'owner', refs: { order: '1' }, tags: ['keyed'] });
      await ctx.step('check', child => child.failed('Declined'));
      ctx.failed();
      return ctx;
    });
    assert.equal(fixture.calls.at(-1).subSteps[0].payload.message, 'Declined');
    assert.equal(result.threadId, 'id:keyed');
    assert.deepEqual(fixture.calls.at(-1).thread, { label: 'Keyed', rulebookName: 'flow', role: 'owner', refs: { order: '1' }, tags: ['keyed'] });
    await request(connection, { action: 'heartbeat' });
    await connection.close();
  });

  test(`${transport}: refs, linked threads, invitation/direct join and both terminal states`, { timeout: 10000 }, async t => {
    const fixture = await engine(t, transport);
    const connection = await connect(t, fixture, transport);
    const thread = await connection.thread('source');
    await thread.addRefs({ customer: 'c1' });
    await thread.linkThread('01234567-89ab-cdef-0123-456789abcdef', 'parent');
    assert.equal(thread.refs['linkedThread:parent'], '01234567-89ab-cdef-0123-456789abcdef');
    const invite = await thread.inviteParty({ role: 'supplier', accessLevel: 'observer', expiresIn: '12h' });
    assert.equal(invite.role, 'supplier');
    assert.equal(invite.expiresAt, 1900000000);
    assert.equal((await connection.join(invite.token)).threadId, 'invited:supplier');
    assert.equal((await connection.join(thread.threadId, 'buyer')), thread);
    assert.equal((await thread.complete({ reason: 'finished', extra: 'ignored by Engine' })).status, 'completed');
    assert.equal(connection.threads.has(thread.threadId), false);
    const cancelled = await connection.thread('cancelled');
    assert.equal((await cancelled.cancel('user cancelled')).status, 'cancelled');
    const endings = fixture.calls.filter(message => message.action === 'threadEnd');
    assert.deepEqual(endings.map(message => [message.status, message.reason]), [['completed', 'finished'], ['cancelled', 'user cancelled']]);
    await connection.close();
  });

  test(`${transport}: overlapping legacy operations receive their own replies in reverse completion order`, { timeout: 10000 }, async t => {
    const fixture = await engine(t, transport, (message, answer) => {
      let body;
      if (message.action === 'startThread') body = { threadId: message.threadKey || message.refs?.label, threadKey: message.threadKey };
      if (message.action === 'addRefs') body = { threadId: message.threadId, marker: message.refs.marker };
      if (message.action === 'inviteParty') body = { threadToken: message.role, role: message.role };
      if (message.action === 'recordThreadEvent') body = { threadId: message.threadId, stepId: message.idempotencyKey };
      if (message.action === 'threadEnd') body = { threadStatus: message.status, message: message.threadId };
      if (!body) return false;
      setTimeout(() => answer(body), ['a', 'slow'].some(value => Object.values(message).includes(value) || message.refs?.label === value || message.refs?.marker === value) ? 25 : 0);
      return true;
    });
    const connection = await connect(t, fixture, transport);
    const [a, b, keyed] = await Promise.all([connection.start('a'), connection.start('b'), connection.thread('keyed')]);
    assert.deepEqual([a.threadId, b.threadId, keyed.threadId], ['a', 'b', 'keyed']);
    const refs = await Promise.all([a.addRefs({ marker: 'slow' }), b.addRefs({ marker: 'fast' })]);
    assert.deepEqual(refs.map(value => value.marker), ['slow', 'fast']);
    const invites = await Promise.all([a.inviteParty({ role: 'slow' }), b.inviteParty({ role: 'fast' })]);
    assert.deepEqual(invites.map(value => value.token), ['slow', 'fast']);
    const steps = await Promise.all([
      a.step('same', ctx => { ctx.idempotencyKey('slow'); return ctx; }),
      b.step('same', ctx => { ctx.idempotencyKey('fast'); return ctx; }),
    ]);
    assert.deepEqual(steps.map(ctx => ctx.result.stepId), ['slow', 'fast']);
    const endings = await Promise.all([a.complete(), b.cancel()]);
    assert.deepEqual(endings.map(value => [value.threadId, value.status, value.message]), [['a', 'completed', 'a'], ['b', 'cancelled', 'b']]);
    assert.equal(connection._pendingResponseHandlers.length, 0);
    await connection.close();
  });

  test(`${transport}: permission, validation failures, duplicates and close draining retain their semantics`, { timeout: 10000 }, async t => {
    const fixture = await engine(t, transport, (message, answer) => {
      if (message.action === 'can' && message.stepName === 'denied') { answer({ decision: 'denied', message: 'blocked' }); return true; }
      if (message.action === 'waitFor' && ['violated', 'failed', 'unavailable'].includes(message.stepName)) {
        answer({ decision: message.stepName, stepId: 'event' }); return true;
      }
      if (message.action === 'recordThreadEvent' && message.idempotencyKey === 'duplicate') {
        answer({ status: 'error', isDuplicate: true, message: 'already recorded' }); return true;
      }
      if (message.action === 'joinThread' && message.threadId === 'other-team') {
        answer({ status: 'error', code: 'invite_required', message: 'Invite required' }); return true;
      }
      if (message.action === 'startThread' && message.threadKey === 'slow') {
        setTimeout(() => answer({ threadId: 'slow', threadKey: 'slow' }), 20); return true;
      }
      return false;
    });
    const connection = await connect(t, fixture, transport);
    const thread = await connection.thread('rules');
    const grant = await thread.can('allowed', { context: { array: [1, null], ok: false }, invocationId: 'known-id' });
    assert.equal((await grant.cancel()).decision, 'cancelled');
    await assert.rejects(thread.can('denied'), { code: 'THREADIFY_PERMISSION_DENIED' });
    for (const [decision, code] of [['violated', 'THREADIFY_VALIDATION_VIOLATED'], ['failed', 'THREADIFY_STEP_FAILED'], ['unavailable', 'THREADIFY_VALIDATION_UNAVAILABLE']]) {
      await assert.rejects(thread.waitFor(decision), { code });
    }
    await assert.rejects(connection.join('other-team'), { code: 'invite_required' });
    const dup = await thread.step('dup', ctx => { ctx.idempotencyKey('duplicate'); return ctx; });
    assert.equal(dup.result.duplicate, true);
    await assert.rejects(thread.step('dup', ctx => { ctx.idempotencyKey('duplicate'); ctx.waitFor(); }), { isDuplicate: true });
    const pending = connection.thread('slow').then(thread => thread.step('after-create', ctx => {
      ctx.idempotencyKey('drained');
      return ctx;
    }));
    await connection.close();
    assert.equal((await pending).result.stepId, 'step:drained');
    assert.deepEqual(fixture.calls.slice(-3).map(message => message.action), ['startThread', 'recordThreadEvent', 'closeConnection']);
  });

  test(`${transport}: step/rule/thread notifications, batches, duplicate ACKs and unsubscribe`, { timeout: 10000 }, async t => {
    const fixture = await engine(t, transport);
    const connection = await connect(t, fixture, transport);
    const delivered = [];
    connection.subscribe('step.*', 'paid', notification => { delivered.push(notification.notificationId); notification.ack(); });
    connection.subscribe('rule.violated', 'paid', notification => { delivered.push(notification.notificationId); notification.ack(); });
    connection.subscribe('$thread.completed', notification => { delivered.push(notification.notificationId); notification.ack(); });
    await fixture.waitFor('subscribe', message => message.stepName === 'global');
    const paidSubscription = fixture.calls.filter(message => message.action === 'subscribe' && message.stepName === 'paid').at(-1);
    assert.ok(paidSubscription.eventTypes.includes('step.success'));
    assert.ok(paidSubscription.eventTypes.includes('rule.violated'));
    const notification = (id, source, type) => ({ notificationId: id, threadId: 'thread', stepName: source === 'thread' ? 'global' : 'paid', source, notificationType: type, status: 'passed' });
    fixture.push({ action: 'notification', notification: notification('step', 'step', 'step.success'), ackToken: 'ack-step' });
    fixture.push({ action: 'notification', notification: notification('rule', 'rule', 'rule.violated'), ackToken: 'ack-rule' });
    fixture.push({ action: 'notification_batch', notifications: [
      { ...notification('batch', 'step', 'step.failed'), ackToken: 'ack-batch' },
      { ...notification('thread', 'thread', 'thread.completed'), ackToken: 'ack-thread' }
    ] });
    await fixture.waitFor('ack_notification', message => message.ack_token === 'ack-thread');
    assert.deepEqual(delivered, ['step', 'rule', 'batch', 'thread']);
    fixture.push({ action: 'notification', notification: notification('step', 'step', 'step.success'), ackToken: 'ack-duplicate' });
    await fixture.waitFor('ack_notification', message => message.ack_token === 'ack-duplicate');
    assert.equal(delivered.length, 4, 'duplicate delivery is acknowledged without calling user code twice');
    connection.unsubscribe('$thread.completed');
    await fixture.waitFor('unsubscribe', message => message.stepName === 'global');
    fixture.push({ action: 'notification', notification: notification('ignored', 'thread', 'thread.completed'), ackToken: 'ack-ignored' });
    await delay(10);
    assert.equal(delivered.length, 4);
    const global = [];
    connection.subscribe('step.success', notification => global.push(notification.notificationId));
    await fixture.waitFor('subscribe', message => message.stepName === 'global' && message.eventTypes.includes('step.success'));
    fixture.push({ action: 'notification', notification: { ...notification('global-step', 'step', 'step.success'), stepName: 'elsewhere' }, ackToken: 'ack-global-step' });
    await delay(10);
    assert.deepEqual(global, ['global-step']);
    await connection.close();
  });

  test(`${transport}: raw AppJobRunner registration, checkpoints, heartbeats, failure and release`, { timeout: 10000 }, async t => {
    const fixture = await engine(t, transport, (message, answer) => {
      if (message.action === 'job_step_load' && message.seq === 1) { answer({ hit: true, result: { cached: 7 } }); return true; }
      return false;
    });
    const connection = await connect(t, fixture, transport, 'job-worker');
    const runner = connection._jobRunner;
    let reran = false;
    const definition = step(`parity-${transport}`, async ctx => {
      const cached = await ctx.step('cached', () => { reran = true; });
      assert.deepEqual(cached, { cached: 7 });
      await delay(20);
      await ctx.step('saved', () => [0, false, null], { context: () => ({ count: 0, valid: false }), refs: () => ({ order: 42 }), privateKeys: ['secret'] });
      return null;
    }, { triggerOnly: true, timeout: '1m', retries: { attempts: 2, backoff: '1s' }, inputSchema: { type: 'object' } });
    const failDefinition = step(`parity-fail-${transport}`, async () => { throw new NonRetryableError('bad input'); }, { triggerOnly: true });
    let releaseRun;
    const holdingDefinition = step(`parity-hold-${transport}`, async () => { await new Promise(resolve => { releaseRun = resolve; }); return 'late'; }, { triggerOnly: true });
    await runner.register([definition, failDefinition, holdingDefinition], 2);
    fixture.push({ action: 'job_run', job: definition.name, runId: 'run-ok', leaseToken: 'lease-ok', input: { test: true }, heartbeatIntervalMs: 5, thread: { steps: [] } });
    await fixture.waitFor('job_complete', message => message.runId === 'run-ok');
    assert.equal(reran, false);
    const saved = fixture.calls.find(message => message.action === 'job_step_save');
    assert.deepEqual(saved.result, [0, false, null]);
    assert.deepEqual(saved.context, { count: 0, valid: false });
    assert.deepEqual(saved.refs, { order: '42' });
    assert.equal(saved.hasCustomContext, true);
    assert.deepEqual(saved.privateKeys, ['secret']);
    assert.equal(fixture.calls.find(message => message.action === 'job_complete').result, null);
    assert.ok(fixture.calls.some(message => message.action === 'job_heartbeat'));
    fixture.push({ action: 'job_run', job: failDefinition.name, runId: 'run-fail', leaseToken: 'lease-fail', thread: { steps: [] } });
    assert.equal((await fixture.waitFor('job_fail')).retryable, false);
    fixture.push({ action: 'job_run', job: holdingDefinition.name, runId: 'run-hold', leaseToken: 'lease-hold', thread: { steps: [] } });
    while (!releaseRun) await delay(1);
    await runner.drain(0);
    assert.equal((await fixture.waitFor('job_release')).runId, 'run-hold');
    releaseRun();
    await delay(5);
    assert.equal(fixture.calls.some(message => message.action === 'job_complete' && message.runId === 'run-hold'), false);
    await connection.close();
  });
}

for (const transport of ['websocket', 'grpcweb']) {
  test(`browser ${transport}: scoped public operations and automatic grant renewal`, { timeout: 10000 }, async t => {
    const fixture = await engine(t, transport);
    const original = globalThis.WebSocket;
    globalThis.WebSocket = WebSocket;
    t.after(() => { globalThis.WebSocket = original; });
    let issued = 0;
    const connection = await ThreadifyBrowser.connect(fixture.url, { transport: transport === 'grpcweb' ? 'grpc' : 'websocket', getAccessToken: () => ({
      token: `tfb_grant_${++issued}`, expires_at: new Date(Date.now() + (issued === 1 ? 1800 : 60000)).toISOString()
    }) });
    t.after(() => connection.ws.close());
    const thread = await connection.thread('allowed');
    await thread.step('clicked', ctx => {
      ctx.idempotencyKey('web');
      ctx.subStep('ui', { checked: false });
    });
    const permission = await thread.can('submit', { invocationId: 'browser-invocation' });
    await permission.cancel();
    assert.equal((await thread.waitFor('saved', { stepId: 'exact' })).stepId, 'exact');
    await thread.addRefs({ form: 'signup' });
    const before = fixture.calls.length;
    await connection.step('allowed', 'direct', ctx => ctx.thread({ label: 'Browser session' }));
    assert.equal(fixture.calls.length, before + 1);
    assert.equal(fixture.calls.at(-1).threadKey, 'allowed');
    assert.equal(fixture.calls.at(-1).thread.label, 'Browser session');
    await assert.rejects(connection.getThread('archived'), /GraphQL URL not configured/);
    const renewed = await fixture.waitFor('renewBrowserToken');
    assert.equal(renewed.browserToken, 'tfb_grant_2');
    assert.equal(issued, 2);
    assert.equal((await thread.cancel('navigated away')).status, 'cancelled');
    await connection.close();
    assert.equal(fixture.calls.some(message => !!message.apiKey), false);
  });
}
