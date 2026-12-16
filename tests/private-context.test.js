import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Connection } from '../src/Thread.js';

test('addContext rejects the removed private flag instead of silently ignoring it', async t => {
  const rpc = new EventEmitter();
  const connection = new Connection(rpc, 'key');
  connection.isConnected = true;
  t.after(() => rpc.emit('close'));
  await assert.rejects(connection.step('order', 'payment', ctx =>
    ctx.addContext({ cardLast4: '4242' }, true)), /no private context/);
});
