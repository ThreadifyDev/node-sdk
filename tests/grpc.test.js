import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { Server, ServerCredentials, Metadata, status } from '@grpc/grpc-js';
import { Threadify } from '../src/index.js';
import { ThreadifyBrowser } from '../src/browser.js';
import { request } from '../src/Wait.js';
import { GrpcTransport } from '../src/GrpcTransport.js';
import { ThreadifyService, OperationResponse } from '../src/generated/threadify/v1/sdk.js';

const require = createRequire(import.meta.url);
const sessionId = 'opaque-test-session';
const result = (data = {}, extra = {}) => OperationResponse.fromJson({ status: 'success', data: { status: 'success', ...data }, ...extra });

async function nativeEngine(t, { prefix = '', overrides = {} } = {}) {
  const server = new Server();
  const calls = [];
  const streams = [];
  const definition = Object.fromEntries(ThreadifyService.methods.map(method => [method.name, {
    path: `${prefix}/${ThreadifyService.typeName}/${method.name}`,
    requestStream: false, responseStream: !!method.serverStreaming,
    requestSerialize: value => Buffer.from(method.I.toBinary(value)),
    requestDeserialize: value => method.I.fromBinary(value),
    responseSerialize: value => Buffer.from(method.O.toBinary(value)),
    responseDeserialize: value => method.O.fromBinary(value)
  }]));
  const implementation = {};
  for (const method of ThreadifyService.methods) {
    implementation[method.name] = (call, callback) => {
      const message = method.I.toJson(call.request);
      calls.push({ method: method.name, message, metadata: call.metadata });
      if (method.name !== 'Connect' && call.metadata.get('x-threadify-session')[0] !== sessionId) {
        callback?.({ code: status.UNAUTHENTICATED, details: 'Session required' });
        return;
      }
      if (overrides[method.name]) return overrides[method.name](call, callback, message);
      if (method.name === 'Watch') {
        streams.push(call);
        call.sendMetadata(new Metadata());
        call.write(result({ action: 'ready' }));
        return;
      }
      if (method.name === 'Connect') return callback(null, result({ action: 'connect' }, { sessionId }));
      if (method.name === 'StartThread') return callback(null, result({ action: 'startThread', threadId: 'thread-' + message.threadKey, threadKey: message.threadKey, refs: message.refs || {} }));
      if (method.name === 'RecordThreadEvent') return callback(null, result({ action: 'recordThreadEvent', threadId: message.threadId, stepId: 'step-1', ...(message.waitFor ? { validation: { decision: 'passed', stepId: 'step-1' } } : {}) }));
      if (method.name === 'Can') return callback(null, result({ action: 'can', decision: message.cancel ? 'cancelled' : 'allowed', invocationId: message.invocationId, threadId: message.threadId, stepName: message.stepName }));
      if (method.name === 'WaitFor') return callback(null, result({ action: 'waitFor', decision: 'passed', stepId: message.stepId || 'step-1' }));
      callback(null, result());
    };
  }
  server.addService(definition, implementation);
  const port = await new Promise((resolve, reject) => server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, value) => error ? reject(error) : resolve(value)));
  t.after(() => server.forceShutdown());
  return { url: `http://127.0.0.1:${port}${prefix}`, calls, streams };
}

for (const [format, SDK] of [['ESM', Threadify], ['CommonJS', require('../dist/index.cjs').Threadify]]) {
  test(`${format}: native gRPC preserves SDK operations, typed payloads and proxy prefixes`, async t => {
    const engine = await nativeEngine(t, { prefix: '/proxy/engine' });
    const originalWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = undefined;
    t.after(() => { globalThis.WebSocket = originalWebSocket; });
    const conn = await SDK.create({ engineUrl: engine.url, apiKey: 'service-key', serviceName: 'orders' }).connect();
    t.after(() => conn.rpc.close());
    assert.equal(engine.streams.length, 1, 'Watch is active before connect resolves');
    const thread = await conn.thread('order:42', { refs: { customer: 'alice' } });
    const grant = await thread.can('charge', { context: { amount: 12, nested: { valid: true } } });
    const { result: step } = await thread.step('charge', ctx => {
      ctx.addContext({ amount: 12 });
      ctx.waitFor();
      return ctx;
    });
    assert.equal(step.validation.decision, 'passed');
    assert.equal((await thread.waitFor('settled', { stepId: 'exact-event' })).stepId, 'exact-event');
    assert.equal((await grant.cancel()).decision, 'cancelled');
    await thread.addRefs({ shipment: 'parcel-1' });
    await conn.close();
    const find = name => engine.calls.find(call => call.method === name);
    assert.equal(find('Connect').message.apiKey, 'service-key');
    assert.equal(find('Connect').message.serviceName, 'orders');
    assert.deepEqual(find('Can').message.context, { amount: 12, nested: { valid: true } });
    assert.equal(find('RecordThreadEvent').message.invocationId, grant.invocationId);
    assert.equal(find('RecordThreadEvent').message.context.amount, '12');
    assert.ok(find('CloseConnection'));
    assert.ok(engine.calls.every(call => !Object.hasOwn(call.message, 'action')));
    assert.equal(conn.isConnected, false);
  });
}

test('native gRPC cancellation aborts the outstanding unary call without closing the session', async t => {
  let waiting;
  const started = new Promise(resolve => { waiting = resolve; });
  let cancelled;
  const remoteCancelled = new Promise(resolve => { cancelled = resolve; });
  const engine = await nativeEngine(t, { overrides: {
    WaitFor: call => { call.on('cancelled', cancelled); waiting(); }
  } });
  const conn = await Threadify.connect(engine.url, 'key');
  t.after(() => conn.rpc.close());
  const thread = await conn.thread('order:cancel');
  const abort = new AbortController();
  const pending = thread.waitFor('settled', { signal: abort.signal });
  const rejected = assert.rejects(pending, error => error.code === 'THREADIFY_WAIT_CANCELLED');
  await started;
  abort.abort();
  await rejected;
  await remoteCancelled;
  assert.equal(conn.isConnected, true);
  assert.equal((await conn.thread('order:next')).threadKey, 'order:next');
  await conn.close();
});

test('native gRPC delivers pushes and keeps notification acknowledgements unary', async t => {
  let resolveAck;
  const acknowledged = new Promise(resolve => { resolveAck = resolve; });
  const engine = await nativeEngine(t, { overrides: { AcknowledgeNotification: (_call, callback, message) => {
    resolveAck(message);
    callback(null, result());
  } } });
  const conn = await Threadify.connect(engine.url, 'key');
  t.after(() => conn.rpc.close());
  const delivery = new Promise(resolve => conn.rpc.on('message', raw => {
    const message = JSON.parse(raw);
    if (message.action === 'job_run') resolve(message);
  }));
  engine.streams[0].write(result({ action: 'job_run', runId: 'run-1', input: { enabled: true } }));
  assert.deepEqual((await delivery).input, { enabled: true });
  conn.subscribe('step.success', 'charged', notification => notification.ack());
  engine.streams[0].write(result({ action: 'notification', ackToken: 'ack-1', notification: {
    notificationId: 'notif-1', threadId: 'thread-1', stepName: 'charged', status: 'passed', stepStatus: 'success'
  } }));
  const ack = await acknowledged;
  assert.equal(ack.notification_id, 'notif-1');
  assert.equal(ack.ack_token, 'ack-1');
  await conn.close();
});

test('native gRPC rejects authentication failures directly without fallback', async t => {
  const engine = await nativeEngine(t, { overrides: { Connect: (_call, callback) => callback({ code: status.UNAUTHENTICATED, details: 'Invalid grant' }) } });
  await assert.rejects(Threadify.connect(engine.url, 'bad'), /Invalid grant/);
  assert.deepEqual(engine.calls.map(call => call.method), ['Connect']);
});

test('native gRPC uses the Engine URL default port and never substitutes TLS or plaintext', () => {
  for (const [url, expected] of [['http://localhost', 'localhost:80'], ['https://localhost', 'localhost:443'], ['http://[::1]', '[::1]:80']]) {
    const rpc = new GrpcTransport(url);
    assert.equal(rpc.transport.client.getChannel().getTarget(), 'dns:' + expected);
    rpc.close();
  }
});

test('native gRPC Connect rejects a Watch stream that sends headers but no ready acknowledgement', async t => {
  const engine = await nativeEngine(t, { overrides: { Watch: call => {
    call.sendMetadata(new Metadata());
    call.write(result({ action: 'not-ready' }));
  } } });
  await assert.rejects(Threadify.connect(engine.url, 'key'), /acknowledge the gRPC event stream/);
});

test('native gRPC forwards an ordinary caller deadline beyond the default request timeout', async t => {
  let remaining;
  const engine = await nativeEngine(t, { overrides: { JobComplete: (call, callback) => {
    remaining = Number(call.getDeadline()) - Date.now();
    callback(null, result());
  } } });
  const conn = await Threadify.connect(engine.url, 'key');
  t.after(() => conn.rpc.close());
  await request(conn, { action: 'job_complete', runId: 'run', leaseToken: 'lease', result: { success: true } }, { timeout: 30000 });
  assert.ok(remaining > 25000 && remaining <= 30000, `expected caller's 30s deadline, got ${remaining}ms`);
  await conn.close();
});

function frame(bytes, trailer = false) {
  const header = Buffer.alloc(5);
  header[0] = trailer ? 0x80 : 0;
  header.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([header, bytes]);
}

async function webEngine(t, override) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const method = ThreadifyService.methods.find(method => req.url === `/proxy/${ThreadifyService.typeName}/${method.name}`);
    if (!method) { res.writeHead(404).end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    assert.equal(bytes[0], 0);
    assert.equal(bytes.readUInt32BE(1), bytes.length - 5);
    const message = method.I.toJson(method.I.fromBinary(bytes.subarray(5)));
    calls.push({ method: method.name, message, headers: req.headers });
    if (override?.(method, message, req, res)) return;
    let response;
    if (method.name === 'Connect') response = result({ action: 'connect' }, { sessionId });
    else if (method.name === 'StartThread') response = result({ action: 'startThread', threadId: 'thread-1', threadKey: message.threadKey });
    else if (method.name === 'RecordThreadEvent') response = result({ action: 'recordThreadEvent', stepId: 'step-1' });
    else response = result();
    res.writeHead(200, { 'content-type': 'application/grpc-web+proto' });
    res.end(Buffer.concat([frame(OperationResponse.toBinary(response)), frame(Buffer.from('grpc-status: 0\r\n'), true)]));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}/proxy`, calls };
}

const grant = () => ({ token: 'tfb_test_grant', expires_at: new Date(Date.now() + 60000).toISOString() });

test('browser gRPC-Web uses typed unary operations, grant renewal and fetch without credentials', async t => {
  const engine = await webEngine(t);
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;
  const fetches = [];
  globalThis.WebSocket = undefined;
  globalThis.fetch = (url, options) => { fetches.push({ url, options }); return originalFetch(url, options); };
  t.after(() => { globalThis.fetch = originalFetch; globalThis.WebSocket = originalWebSocket; });
  const conn = await ThreadifyBrowser.connect(engine.url, { getAccessToken: grant });
  t.after(() => conn.rpc.close());
  const thread = await conn.thread('order:web');
  await thread.step('clicked', ctx => ctx.addContext({ target: 'button' }));
  await request(conn, { action: 'renewBrowserToken', browserToken: 'tfb_renewed_grant' });
  await conn.close();
  assert.equal(engine.calls[0].message.browserToken, 'tfb_test_grant');
  assert.equal(engine.calls[0].message.apiKey, undefined);
  assert.equal(engine.calls.find(call => call.method === 'RenewBrowserToken').message.browserToken, 'tfb_renewed_grant');
  assert.ok(engine.calls.every(call => call.method !== 'Watch'));
  assert.ok(engine.calls.slice(1).every(call => call.headers['x-threadify-session'] === sessionId));
  assert.ok(fetches.every(call => call.options.credentials === 'omit' && call.options.redirect === 'error'));
  assert.ok(fetches.every(call => new Headers(call.options.headers).get('content-type') === 'application/grpc-web+proto'));
});

test('browser gRPC-Web surfaces trailers-only permission denial directly without fallback', async t => {
  const engine = await webEngine(t, (_method, _message, _req, res) => {
    res.writeHead(200, { 'content-type': 'application/grpc-web+proto', 'grpc-status': '7', 'grpc-message': 'Browser%20grant%20denied' });
    res.end();
    return true;
  });
  await assert.rejects(ThreadifyBrowser.connect(engine.url, { getAccessToken: grant }), /Browser grant denied/);
  assert.deepEqual(engine.calls.map(call => call.method), ['Connect']);
});

test('browser gRPC-Web caller cancellation aborts fetch and keeps the session usable', async t => {
  let waiting;
  const started = new Promise(resolve => { waiting = resolve; });
  let cancelled;
  const remoteCancelled = new Promise(resolve => { cancelled = resolve; });
  const engine = await webEngine(t, (method, _message, _req, res) => {
    if (method.name !== 'WaitFor') return false;
    res.once('close', cancelled);
    waiting();
    return true;
  });
  const conn = await ThreadifyBrowser.connect(engine.url, { getAccessToken: grant });
  t.after(() => conn.rpc.close());
  const thread = await conn.thread('order:cancel');
  const abort = new AbortController();
  const pending = thread.waitFor('settled', { signal: abort.signal });
  const rejected = assert.rejects(pending, error => error.code === 'THREADIFY_WAIT_CANCELLED');
  await started;
  abort.abort();
  await rejected;
  await remoteCancelled;
  assert.equal((await conn.thread('order:next')).threadKey, 'order:next');
  await conn.close();
});

test('removed transport option fails before opening a connection', async () => {
  for (const transport of ['websocket', 'grpc', 'auto']) {
    await assert.rejects(Threadify.connect('http://localhost:1', 'key', null, { transport }), /transport/);
    await assert.rejects(Threadify.create({ engineUrl: 'http://localhost:1', apiKey: 'key', transport }).connect(), /transport/);
    await assert.rejects(ThreadifyBrowser.connect('http://localhost:1', { transport, getAccessToken: grant }), /transport/);
  }
});
