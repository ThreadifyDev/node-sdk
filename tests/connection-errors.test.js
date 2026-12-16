import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Connection, ThreadInstance, connectionClosedError } from '../src/Thread.js';

// Fail promptly instead of letting an unresolved SDK promise stall the test run.
async function observed(promise) {
  let timer;
  try { return await Promise.race([promise.then(() => 'resolved', e => e), new Promise(resolve => { timer = setTimeout(() => resolve('hung'), 1000); })]); }
  finally { clearTimeout(timer); }
}

for (const operation of ['start', 'step', 'complete']) {
  test(`${operation} rejects when Engine closes the transport while a response is pending`, async () => {
    const rpc = new EventEmitter();
    rpc.readyState = 1;
    rpc.send = () => {};
    const connection = new Connection(rpc, 'test-api-key', 'sdk-test');
    connection.isConnected = true;
    const thread = new ThreadInstance(connection, 'thread-id', null, null, null, {});
    const pending = operation === 'start' ? connection.start('test') : operation === 'step' ? thread.step('test', () => {}) : thread.complete();
    await Promise.resolve(); // Let a synchronous callback reach the report.
    rpc.readyState = 3;
    rpc.emit('close', 'UNAVAILABLE', 'RPC session closed');
    const result = await observed(pending);
    assert.ok(result instanceof Error, `expected rejection, got ${result}`);
    assert.equal(result.code, 'THREADIFY_CONNECTION_CLOSED');
    assert.equal(result.status, 502);
    assert.equal(connection._pendingResponseHandlers.length, 0);
  });
}

test('gRPC Watch stream policy denials and disconnects map cleanly on pending operations', async t => {
  const { Server, ServerCredentials, Metadata, status } = await import('@grpc/grpc-js');
  const { ThreadifyService, OperationResponse } = await import('../src/generated/threadify/v1/sdk.js');
  const { Threadify } = await import('../src/index.js');
  for (const [grpcStatus, details, expectedCode, expectedStatus] of [
    [status.RESOURCE_EXHAUSTED, 'Registry allowance exceeded', 'THREADIFY_ALLOWANCE_EXCEEDED', 429],
    [status.PERMISSION_DENIED, 'Engine license unavailable', 'THREADIFY_LICENSE_UNAVAILABLE', 503],
    [status.UNAVAILABLE, 'accounting unavailable', 'THREADIFY_ACCOUNTING_UNAVAILABLE', 503],
    [status.UNAVAILABLE, 'RPC session closed', 'THREADIFY_CONNECTION_CLOSED', 502],
  ]) {
    let watchCall;
    let onStartReceived;
    const startReceived = new Promise(resolve => { onStartReceived = resolve; });
    const server = new Server();
    const definition = Object.fromEntries(ThreadifyService.methods.map(method => [method.name, {
      path: `/${ThreadifyService.typeName}/${method.name}`,
      requestStream: false,
      responseStream: !!method.serverStreaming,
      requestSerialize: value => Buffer.from(method.I.toBinary(value)),
      requestDeserialize: value => method.I.fromBinary(value),
      responseSerialize: value => Buffer.from(method.O.toBinary(value)),
      responseDeserialize: value => method.O.fromBinary(value),
    }]));
    const implementation = Object.fromEntries(ThreadifyService.methods.map(method => [
      method.name,
      (call, callback) => {
        if (method.name === 'Connect') {
          callback(null, OperationResponse.fromJson({ status: 'success', sessionId: 'sess-1', data: { action: 'connect', status: 'success' } }));
          return;
        }
        if (method.name === 'Watch') {
          watchCall = call;
          call.sendMetadata(new Metadata());
          call.write(OperationResponse.fromJson({ status: 'success', data: { action: 'ready', status: 'success' } }));
          return;
        }
        if (method.name === 'StartThread') {
          onStartReceived();
          return;
        }
        callback?.(null, OperationResponse.fromJson({ status: 'success', data: { status: 'success' } }));
      },
    ]));
    server.addService(definition, implementation);
    const port = await new Promise((resolve, reject) =>
      server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (err, value) => err ? reject(err) : resolve(value))
    );
    t.after(() => server.forceShutdown());
    const connection = await Threadify.connect(`http://127.0.0.1:${port}`, 'test-key', 'sdk-test');
    t.after(() => connection.rpc.close());
    const pending = connection.start('test');
    await startReceived;
    watchCall.emit('error', { code: grpcStatus, details });
    const error = await observed(pending);
    assert.ok(error instanceof Error, `expected rejection, got ${error}`);
    assert.equal(error.code, expectedCode);
    assert.equal(error.status, expectedStatus);
    assert.equal(connection._pendingResponseHandlers.length, 0);
  }
  assert.deepEqual(Object.keys(connectionClosedError()).sort(), ['code', 'status']);
  assert.deepEqual(Object.keys(connectionClosedError('RESOURCE_EXHAUSTED', 'Registry allowance exceeded')).sort(), ['code', 'status']);
});

test('HTTP allowance denial survives SDK GraphQL error handling', async t => {
  const {DataRetriever} = await import('../src/DataRetriever.js');
  t.mock.method(globalThis, 'fetch', async () => new Response('', {status: 429}));
  await assert.rejects(new DataRetriever('http://localhost/graphql', 'key').getThread('id'), {status: 429, code: 'THREADIFY_ALLOWANCE_EXCEEDED'});
});

test('successful response remains successful and clears the pending listener', async () => {
  const rpc = new EventEmitter(); rpc.readyState = 1; let sent; rpc.send = raw => { sent = JSON.parse(raw); };
  const connection = new Connection(rpc, 'key'); connection.isConnected = true;
  const pending = connection.start('test');
  rpc.emit('message', Buffer.from(JSON.stringify({action: 'startThread', requestId: sent.requestId, status: 'success', threadId: 'created-id'})));
  assert.equal((await pending).id, 'created-id');
  assert.equal(connection._pendingResponseHandlers.length, 0);
  rpc.emit('close');
});

test('SDK connect rejects gRPC policy denials with code and clears handshake timeout', async t => {
  const { Server, ServerCredentials, status } = await import('@grpc/grpc-js');
  const { ThreadifyService } = await import('../src/generated/threadify/v1/sdk.js');
  const { Threadify } = await import('../src/index.js');
  for (const [grpcStatus, details, expectedCode] of [
    [status.RESOURCE_EXHAUSTED, 'Registry allowance exceeded', 'RESOURCE_EXHAUSTED'],
    [status.PERMISSION_DENIED, 'Engine license unavailable', 'PERMISSION_DENIED'],
    [status.UNAVAILABLE, 'accounting unavailable', 'UNAVAILABLE'],
  ]) {
    const server = new Server();
    const definition = Object.fromEntries(ThreadifyService.methods.map(method => [method.name, {
      path: `/${ThreadifyService.typeName}/${method.name}`,
      requestStream: false,
      responseStream: !!method.serverStreaming,
      requestSerialize: value => Buffer.from(method.I.toBinary(value)),
      requestDeserialize: value => method.I.fromBinary(value),
      responseSerialize: value => Buffer.from(method.O.toBinary(value)),
      responseDeserialize: value => method.O.fromBinary(value),
    }]));
    const implementation = Object.fromEntries(ThreadifyService.methods.map(method => [
      method.name,
      (_call, callback) => callback?.({ code: grpcStatus, details }),
    ]));
    server.addService(definition, implementation);
    const port = await new Promise((resolve, reject) =>
      server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (err, value) => err ? reject(err) : resolve(value))
    );
    t.after(() => server.forceShutdown());
    await assert.rejects(
      Threadify.connect(`http://127.0.0.1:${port}`, 'key', 'test'),
      err => err.code === expectedCode && err.message.includes(details)
    );
  }
});

test('SDK connect rejects when Engine closes the gRPC Watch stream before ready acknowledgement', async t => {
  const { Server, ServerCredentials, Metadata } = await import('@grpc/grpc-js');
  const { ThreadifyService, OperationResponse } = await import('../src/generated/threadify/v1/sdk.js');
  const { Threadify } = await import('../src/index.js');
  const server = new Server();
  const definition = Object.fromEntries(ThreadifyService.methods.map(method => [method.name, {
    path: `/${ThreadifyService.typeName}/${method.name}`,
    requestStream: false,
    responseStream: !!method.serverStreaming,
    requestSerialize: value => Buffer.from(method.I.toBinary(value)),
    requestDeserialize: value => method.I.fromBinary(value),
    responseSerialize: value => Buffer.from(method.O.toBinary(value)),
    responseDeserialize: value => method.O.fromBinary(value),
  }]));
  const implementation = Object.fromEntries(ThreadifyService.methods.map(method => [
    method.name,
    (call, callback) => {
      if (method.name === 'Connect') {
        callback(null, OperationResponse.fromJson({ status: 'success', sessionId: 'sess-1', data: { action: 'connect', status: 'success' } }));
        return;
      }
      if (method.name === 'Watch') {
        call.sendMetadata(new Metadata());
        call.end();
        return;
      }
      callback?.(null, OperationResponse.fromJson({ status: 'success', data: { status: 'success' } }));
    },
  ]));
  server.addService(definition, implementation);
  const port = await new Promise((resolve, reject) =>
    server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (err, value) => err ? reject(err) : resolve(value))
  );
  t.after(() => server.forceShutdown());
  await assert.rejects(Threadify.connect(`http://127.0.0.1:${port}`, 'key', 'test'), /event stream ended/);
});
