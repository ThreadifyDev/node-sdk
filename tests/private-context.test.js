import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Connection } from '../src/Thread.js';

test('addContext rejects the removed private flag instead of silently ignoring it', async t => {
  const ws = new EventEmitter();
  const connection = new Connection(ws, 'key');
  connection.isConnected = true;
  t.after(() => ws.emit('close', 1000, Buffer.alloc(0)));
  await assert.rejects(connection.step('order', 'payment', ctx =>
    ctx.addContext({ cardLast4: '4242' }, true)), /no private context/);
});
