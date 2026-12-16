import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { Server, ServerCredentials, Metadata } from '@grpc/grpc-js';
import { Threadify } from '../src/index.js';
import { engineEndpoints } from '../src/Endpoints.js';
import { ThreadifyService, OperationResponse } from '../src/generated/threadify/v1/sdk.js';

const require = createRequire(import.meta.url);
const commonjs = require('../dist/index.cjs');

test('engineEndpoints returns normalized engineUrl and graphqlUrl without wsUrl', () => {
  const endpoints = engineEndpoints('https://engine.example.com/proxy/customer/');
  assert.deepEqual(endpoints, {
    engineUrl: 'https://engine.example.com/proxy/customer',
    graphqlUrl: 'https://engine.example.com/proxy/customer/graphql',
  });
  assert.equal('wsUrl' in endpoints, false);
});

// Exercise real native gRPC and HTTP GraphQL transports, including deployment path prefixes, in both package formats.
for (const [format, SDK] of [['ESM', Threadify], ['CommonJS', commonjs.Threadify]]) {
  for (const prefix of ['', '/proxy/engine/customer']) {
    test(`${format}: one engineUrl connects over gRPC and queries GraphQL through ${prefix || '/'}`, async t => {
      const calls = [];
      const graphqlServer = http.createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        calls.push({ kind: 'graphql', path: req.url, auth: req.headers['x-api-key'], body: JSON.parse(body) });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: { thread: { id: 'thread-test', name: 'Test' } } }));
      });
      await new Promise(resolve => graphqlServer.listen(0, '127.0.0.1', resolve));
      t.after(() => {
        graphqlServer.closeAllConnections?.();
        graphqlServer.close();
      });

      const grpcServer = new Server();
      const watchStreams = new Set();
      const definition = Object.fromEntries(ThreadifyService.methods.map(method => [method.name, {
        path: `${prefix}/${ThreadifyService.typeName}/${method.name}`,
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
          if (method.name === 'Watch') {
            watchStreams.add(call);
            call.on('cancelled', () => watchStreams.delete(call));
            calls.push({ kind: 'grpc', method: 'Watch', path: `${prefix}/${ThreadifyService.typeName}/Watch` });
            call.sendMetadata(new Metadata());
            call.write(OperationResponse.fromJson({ status: 'success', data: { action: 'ready', status: 'success' } }));
            return;
          }
          const message = method.I.toJson(call.request);
          calls.push({ kind: 'grpc', method: method.name, path: `${prefix}/${ThreadifyService.typeName}/${method.name}`, message });
          if (method.name === 'Connect') {
            callback(null, OperationResponse.fromJson({ status: 'success', sessionId: 'engine-url-session', data: { action: 'connect', status: 'success' } }));
            return;
          }
          callback(null, OperationResponse.fromJson({ status: 'success', data: { status: 'success' } }));
        },
      ]));
      grpcServer.addService(definition, implementation);
      const grpcPort = await new Promise((resolve, reject) =>
        grpcServer.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (err, port) => err ? reject(err) : resolve(port))
      );
      t.after(() => {
        for (const stream of watchStreams) {
          try { stream.end(); } catch { /* ignore */ }
        }
        watchStreams.clear();
        grpcServer.forceShutdown();
      });

      const graphqlPort = graphqlServer.address().port;
      const grpcOrigin = `http://127.0.0.1:${grpcPort}`;
      const graphqlOrigin = `http://127.0.0.1:${graphqlPort}`;
      const originalFetch = globalThis.fetch;
      const fetchedUrls = [];
      t.mock.method(globalThis, 'fetch', (url, init) => {
        fetchedUrls.push(String(url));
        return originalFetch(String(url).replace(grpcOrigin, graphqlOrigin), init);
      });

      const engineUrl = `${grpcOrigin}${prefix}/`;
      const connection = format === 'ESM'
        ? await SDK.connect(engineUrl, 'test-key', 'engine-url-test')
        : await SDK.create({ engineUrl, apiKey: 'test-key', serviceName: 'engine-url-test' }).connect();
      t.after(() => connection.close());

      assert.equal(connection.graphqlUrl, `${grpcOrigin}${prefix}/graphql`);
      const thread = await connection.getThread('thread-test');
      assert.equal(thread.id, 'thread-test');
      assert.equal(calls[0].method, 'Connect');
      assert.equal(calls[0].path, `${prefix}/${ThreadifyService.typeName}/Connect`);
      assert.equal(calls[0].message.apiKey, 'test-key');
      assert.equal(calls[0].message.serviceName, 'engine-url-test');
      assert.equal(calls[1].method, 'Watch');
      assert.equal(fetchedUrls[0], `${grpcOrigin}${prefix}/graphql`);
      const graphqlCall = calls.find(call => call.kind === 'graphql');
      assert.equal(graphqlCall.path, prefix + '/graphql');
      assert.equal(graphqlCall.auth, 'test-key');
      assert.equal(graphqlCall.body.variables.id, 'thread-test');
      await connection.close();
    });
  }
  test(`${format}: a missing or invalid Engine URL or removed option fails before connecting`, async () => {
    for (const engineUrl of [undefined, '', null, 123, 'engine.test', 'ws://engine.test', 'https://user:password@engine.test', 'https://engine.test?key=secret', 'https://engine.test#path']) {
      await assert.rejects(SDK.connect(engineUrl, 'key', 'test'), /engineUrl/);
    }
    await assert.rejects(SDK.create({ apiKey: 'key' }).connect(), /engineUrl is required/);
    // The old signature, connect(apiKey, serviceName), is caught rather than dialled.
    await assert.rejects(SDK.connect('tf_live_key', 'test'), /engineUrl/);
    for (const field of ['engineUrl', 'url', 'wsUrl', 'graphqlUrl']) {
      await assert.rejects(SDK.connect('https://engine.test', 'key', 'test', { [field]: 'https://other.test' }), /first argument/);
    }
    for (const transport of ['websocket', 'grpc', 'auto']) {
      await assert.rejects(SDK.connect('https://engine.test', 'key', 'test', { transport }), /transport/);
      await assert.rejects(SDK.create({ engineUrl: 'https://engine.test', apiKey: 'key', transport }).connect(), /transport/);
    }
  });
}
