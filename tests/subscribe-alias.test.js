import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Connection } from '../src/Thread.js';

test('subscribe accepts the rulebook spelling of thread events ($thread.completed)', () => {
  const ws = new EventEmitter();
  ws.readyState = 1;
  const sent = [];
  ws.send = (data) => sent.push(JSON.parse(data));
  const connection = new Connection(ws, 'test-api-key', 'sdk-test');
  connection.isConnected = true;

  const calls = [];
  connection.subscribe('$thread.completed', (n) => calls.push(n));
  assert.ok(connection.notificationHandlers.has('thread.completed:global'));
  const sub = sent.find((m) => m.action === 'subscribe');
  assert.equal(sub.stepName, 'global');
  assert.deepEqual(sub.eventTypes, ['thread.completed']);

  connection._triggerHandlers('thread.completed', { stepName: 'global', threadId: 't-1' });
  assert.equal(calls.length, 1);

  connection.unsubscribe('$thread.completed', 'global');
  assert.ok(!connection.notificationHandlers.has('thread.completed:global'));

  // Close the socket so the connection's timers stop and the test can exit.
  ws.readyState = 3;
  ws.emit('close', 1000, Buffer.alloc(0));
});
