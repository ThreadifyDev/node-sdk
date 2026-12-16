import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Connection, ThreadInstance } from '../src/Thread.js';

function makeConnection() {
  const rpc = new EventEmitter();
  const sent = [];
  rpc.readyState = 1;
  rpc.send = (raw) => sent.push(JSON.parse(raw));
  rpc.close = () => {
    rpc.readyState = 3;
  };
  const connection = new Connection(rpc, 'test-api-key', 'sdk-test');
  connection.isConnected = true;
  connection._stopHeartbeat();
  return { rpc, sent, connection };
}

test('join registers joined ThreadInstance in connection.threads, reuses existing instance, and clears pending handler', async () => {
  const { rpc, sent, connection } = makeConnection();
  const pending = connection.join('thread-same-team', 'supplier');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, 'joinThread');
  assert.equal(sent[0].threadId, 'thread-same-team');
  assert.equal(sent[0].role, 'supplier');
  assert.equal(typeof sent[0].requestId, 'string');
  assert.ok(sent[0].requestId.length > 0);

  rpc.emit('message', Buffer.from(JSON.stringify({
    action: 'joinThread',
    requestId: sent[0].requestId,
    status: 'success',
    threadId: 'thread-same-team',
    rulebookId: 'rulebook-1',
    role: 'supplier',
    accessLevel: 'participant'
  })));

  const thread = await pending;
  assert.equal(thread.threadId, 'thread-same-team');
  assert.equal(thread.role, 'supplier');
  assert.equal(thread.accessLevel, 'participant');
  assert.equal(connection.threads.get('thread-same-team'), thread);
  assert.equal(connection._pendingResponseHandlers.length, 0);

  // Joining the same threadId again reuses the existing ThreadInstance.
  const pendingReuse = connection.join('thread-same-team', 'observer');
  rpc.emit('message', Buffer.from(JSON.stringify({
    action: 'joinThread',
    requestId: sent[1].requestId,
    status: 'success',
    threadId: 'thread-same-team',
    rulebookId: 'rulebook-1',
    role: 'observer',
    accessLevel: 'observer'
  })));
  const reused = await pendingReuse;
  assert.equal(reused, thread);
  assert.equal(reused.role, 'observer');
  assert.equal(reused.accessLevel, 'observer');
});

for (const action of ['joinThread', 'error']) {
  test(`join rejects with code=invite_required and response metadata on action=${action}`, async () => {
    const { rpc, sent, connection } = makeConnection();
    const pending = connection.join('other-team-thread', 'supplier');
    const payload = {
      action,
      requestId: sent[0].requestId,
      status: 'error',
      code: 'invite_required',
      message: "Joining another team's thread requires an invite token"
    };
    rpc.emit('message', Buffer.from(JSON.stringify(payload)));

    await assert.rejects(pending, (err) => {
      assert.ok(err instanceof Error);
      assert.equal(err.code, 'invite_required');
      assert.deepEqual(err.response, payload);
      assert.match(err.message, /invite token/i);
      return true;
    });
    assert.equal(connection._pendingResponseHandlers.length, 0);
  });
}

test('join fills clear invite_required message when server omits message', async () => {
  const { rpc, sent, connection } = makeConnection();
  const pending = connection.join('other-team-thread');
  const payload = {
    action: 'joinThread',
    requestId: sent[0].requestId,
    status: 'error',
    code: 'invite_required'
  };
  rpc.emit('message', Buffer.from(JSON.stringify(payload)));

  await assert.rejects(pending, (err) => {
    assert.equal(err.code, 'invite_required');
    assert.match(err.message, /invite token/i);
    assert.deepEqual(err.response, payload);
    return true;
  });
});

test('concurrent joins correlate responses by requestId and ignore unrelated errors', async () => {
  const { rpc, sent, connection } = makeConnection();
  const first = connection.join('thread-a', 'buyer');
  const second = connection.join('thread-b', 'seller');
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].requestId, sent[1].requestId);

  // Unrelated action="error" (no requestId and mismatched requestId) must not reject either join.
  rpc.emit('message', Buffer.from(JSON.stringify({
    action: 'error',
    status: 'error',
    message: 'unrelated global error'
  })));
  rpc.emit('message', Buffer.from(JSON.stringify({
    action: 'error',
    requestId: 'other-request-id',
    status: 'error',
    message: 'unrelated correlated error'
  })));

  // Reply out of order: second finishes before first.
  rpc.emit('message', Buffer.from(JSON.stringify({
    action: 'joinThread',
    requestId: sent[1].requestId,
    status: 'success',
    threadId: 'thread-b',
    role: 'seller',
    accessLevel: 'participant'
  })));
  rpc.emit('message', Buffer.from(JSON.stringify({
    action: 'joinThread',
    requestId: sent[0].requestId,
    status: 'success',
    threadId: 'thread-a',
    role: 'buyer',
    accessLevel: 'participant'
  })));

  const [threadA, threadB] = await Promise.all([first, second]);
  assert.equal(threadA.threadId, 'thread-a');
  assert.equal(threadA.role, 'buyer');
  assert.equal(threadB.threadId, 'thread-b');
  assert.equal(threadB.role, 'seller');
  assert.equal(connection._pendingResponseHandlers.length, 0);
});

test('join timeout clears pending response handler', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { connection } = makeConnection();

  const pending = connection.join('slow-thread');
  assert.equal(connection._pendingResponseHandlers.length, 1);

  t.mock.timers.tick(10000);
  await assert.rejects(pending, (err) => {
    assert.equal(err.code, 'THREADIFY_WAIT_TIMEOUT');
    assert.match(err.message, /Timed out/i);
    return true;
  });
  assert.equal(connection._pendingResponseHandlers.length, 0);
});

test('inviteParty includes threadId in the RPC payload', async () => {
  const { rpc, sent, connection } = makeConnection();
  const thread = new ThreadInstance(connection, 'thread-abc', null, 'owner', 'owner', {});

  const pending = thread.inviteParty({ role: 'supplier', accessLevel: 'observer', expiresIn: '12h' });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    action: 'inviteParty',
    requestId: sent[0].requestId,
    threadId: 'thread-abc',
    role: 'supplier',
    accessLevel: 'observer',
    expiresIn: '12h'
  });

  rpc.emit('message', Buffer.from(JSON.stringify({
    action: 'inviteParty',
    requestId: sent[0].requestId,
    status: 'success',
    threadToken: 'hdr.pay.sig',
    role: 'supplier',
    accessLevel: 'observer',
    expiresAt: '2026-12-06T00:00:00Z'
  })));

  const invite = await pending;
  assert.equal(invite.token, 'hdr.pay.sig');
  assert.equal(invite.threadId, 'thread-abc');
  assert.equal(invite.role, 'supplier');
  assert.equal(invite.accessLevel, 'observer');
});
