import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { ThreadifyBrowser } from '@threadify/sdk/browser';
import { ThreadifyService, OperationResponse } from '../src/generated/threadify/v1/sdk.js';

const sessionId = 'browser-test-session';

function frame(bytes, trailer = false) {
  const header = Buffer.alloc(5);
  header[0] = trailer ? 0x80 : 0;
  header.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([header, bytes]);
}

const okResponse = (data = {}, extra = {}) =>
  OperationResponse.fromJson(JSON.parse(JSON.stringify({ status: 'success', data: { status: 'success', ...data }, ...extra })));

async function startGrpcWebEngine(t) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const method = ThreadifyService.methods.find(m => req.url === `/${ThreadifyService.typeName}/${m.name}`);
    if (!method) { res.writeHead(404).end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    assert.equal(bytes[0], 0);
    assert.equal(bytes.readUInt32BE(1), bytes.length - 5);
    const message = method.I.toJson(method.I.fromBinary(bytes.subarray(5)));
    calls.push({ method: method.name, message, headers: req.headers });
    let response;
    if (method.name === 'Connect') {
      response = okResponse({ action: 'connect' }, { sessionId });
    } else if (method.name === 'RenewBrowserToken') {
      response = okResponse({ action: 'renewBrowserToken' });
    } else if (method.name === 'StartThread') {
      response = okResponse({ action: 'startThread', threadId: 'thread-1', threadKey: message.threadKey });
    } else if (method.name === 'RecordThreadEvent') {
      response = okResponse({ action: 'recordThreadEvent', threadId: message.threadId || 'thread-1', stepId: 'step-1' });
    } else {
      response = okResponse();
    }
    res.writeHead(200, { 'content-type': 'application/grpc-web+proto' });
    res.end(Buffer.concat([frame(OperationResponse.toBinary(response)), frame(Buffer.from('grpc-status: 0\r\n'), true)]));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, calls };
}

test('browser entry uses a scoped grant and binary gRPC-Web without WebSocket', async t => {
  const engine = await startGrpcWebEngine(t);
  const previous = globalThis.WebSocket;
  globalThis.WebSocket = undefined;
  t.after(() => { globalThis.WebSocket = previous; });

  const connection = await ThreadifyBrowser.connect(engine.url, {
    getAccessToken: () => ({ token: 'tfb_test', expires_at: new Date(Date.now() + 300000).toISOString() })
  });
  t.after(() => connection.close());

  assert.equal(engine.calls[0].method, 'Connect');
  assert.equal(engine.calls[0].message.browserToken, 'tfb_test');
  assert.equal(engine.calls[0].message.apiKey, undefined);
  assert.equal(connection.isConnected, true);

  const thread = await connection.thread('order:1');
  await thread.step('order_placed', ctx => ctx.addContext({ orderId: '1' }));

  const before = engine.calls.length;
  await connection.step('order:1', 'checkout', async ctx => {
    await ctx.step('validation', () => true);
    assert.equal(engine.calls.length, before);
  });
  assert.equal(engine.calls.length, before + 1);
  assert.equal(engine.calls.at(-1).method, 'RecordThreadEvent');
  assert.equal(engine.calls.at(-1).message.threadKey, 'order:1');
  assert.equal(engine.calls.at(-1).message.subSteps[0].name, 'validation');
  assert.equal(engine.calls.find(call => call.method === 'StartThread').message.threadKey, 'order:1');
  assert.equal(engine.calls.find(call => call.method === 'RecordThreadEvent').message.threadId, 'thread-1');
  assert.ok(engine.calls.slice(1).every(call => call.headers['x-threadify-session'] === sessionId));

  await assert.rejects(connection.getThread('id'), /GraphQL URL not configured/);
  await connection.close();
});

test('browser entry renews a grant before expiry over gRPC-Web without WebSocket', async t => {
  const engine = await startGrpcWebEngine(t);
  const previous = globalThis.WebSocket;
  globalThis.WebSocket = undefined;
  t.after(() => { globalThis.WebSocket = previous; });

  let issued = 0;
  const connection = await ThreadifyBrowser.connect(engine.url, {
    getAccessToken: () => ({ token: `tfb_${++issued}`, expires_at: new Date(Date.now() + 2000).toISOString() })
  });
  t.after(() => connection.close());

  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.ok(engine.calls.some(call => call.method === 'RenewBrowserToken' && call.message.browserToken === 'tfb_2'));
  await connection.close();
});

test('browser entry enforces HTTPS outside loopback and rejects removed options', async () => {
  let tokenCalled = false;
  const getAccessToken = () => {
    tokenCalled = true;
    return { token: 'tfb_test', expires_at: new Date(Date.now() + 300000).toISOString() };
  };
  await assert.rejects(ThreadifyBrowser.connect({ engineUrl: 'http://localhost:8081', getAccessToken }), /engineUrl/);
  await assert.rejects(ThreadifyBrowser.connect('http://localhost:8081', { wsUrl: 'wss://engine.test', getAccessToken }), /first argument/);
  await assert.rejects(ThreadifyBrowser.connect('http://localhost:8081', { engineUrl: 'https://engine.test', getAccessToken }), /first argument/);
  for (const transport of ['websocket', 'grpc', 'auto']) {
    await assert.rejects(ThreadifyBrowser.connect('http://localhost:8081', { transport, getAccessToken }), /transport/);
  }
  await assert.rejects(
    ThreadifyBrowser.connect('http://engine.example.com', { getAccessToken }),
    /Browser connections require HTTPS outside loopback development/
  );
  await assert.rejects(
    ThreadifyBrowser.connect('http://localhost.evil.com', { getAccessToken }),
    /Browser connections require HTTPS outside loopback development/
  );
  assert.equal(tokenCalled, false, 'invalid options and non-HTTPS URLs must fail before requesting a browser grant');
});
