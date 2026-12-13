import { ThreadifyService, OperationResponse } from './generated/threadify/v1/sdk.js';

// The SDK's public objects retain their existing dispatcher. Each action is
// translated into a distinct, typed RPC; JSON never travels on the gRPC wire.
const operations = {
  connect: 'Connect', closeConnection: 'CloseConnection', heartbeat: 'Heartbeat',
  renewBrowserToken: 'RenewBrowserToken', thread: 'StartThread', startThread: 'StartThread',
  recordThreadEvent: 'RecordThreadEvent', can: 'Can', waitFor: 'WaitFor',
  addRefs: 'AddRefs', closeThread: 'CloseThread', threadEnd: 'CloseThread',
  inviteParty: 'InviteParty', joinThread: 'JoinThread', subscribe: 'Subscribe',
  unsubscribe: 'Unsubscribe', ack_notification: 'AcknowledgeNotification',
  register_jobs: 'RegisterJobs', job_heartbeat: 'JobHeartbeat',
  job_step_load: 'JobStepLoad', job_step_save: 'JobStepSave',
  job_complete: 'JobComplete', job_fail: 'JobFail', job_release: 'JobRelease'
};

function responseObject(response) {
  const envelope = OperationResponse.toJson(response);
  const data = { ...(envelope.data || {}) };
  for (const name of ['status', 'code', 'message', 'sessionId']) {
    if (envelope[name]) data[name] = envelope[name];
  }
  return data;
}

/** Internal event adapter shared by the native and browser RPC transports. */
export class RpcSocket {
  constructor(transport, { watch = false, pathPrefix = '' } = {}) {
    this.transport = transport;
    this.watch = watch;
    this.sessionId = null;
    this.readyState = 0;
    this.listeners = new Map();
    this.pending = new Map();
    this.sequence = 0;
    this.watchAbort = null;
    this.closingSession = false;
    this.methods = new Map(ThreadifyService.methods.map(method => [method.name,
      pathPrefix ? { ...method, service: { ...method.service, typeName: pathPrefix + '/' + method.service.typeName } } : method
    ]));
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.emit('open');
    });
  }

  on(name, handler) {
    const listeners = this.listeners.get(name) || new Set();
    listeners.add(handler);
    this.listeners.set(name, listeners);
    return this;
  }

  off(name, handler) {
    this.listeners.get(name)?.delete(handler);
    return this;
  }

  emit(name, ...args) {
    for (const handler of [...(this.listeners.get(name) || [])]) handler(...args);
  }

  send(value, options = {}) {
    if (this.readyState !== 1) throw new Error('Threadify gRPC connection is closed');
    const message = JSON.parse(value);
    if (message.action === 'cancelWait') {
      this.cancelRequest(message.targetRequestId);
      return;
    }
    const method = this.methods.get(operations[message.action]);
    if (!method) throw new Error(`Unsupported Threadify gRPC operation: ${message.action}`);
    if (message.action !== 'connect' && !this.sessionId) throw new Error('Threadify gRPC session is not connected');
    const key = message.requestId || `rpc-${++this.sequence}`;
    if (this.pending.has(key)) throw new Error('Duplicate Threadify gRPC request ID');
    // JSON conversion understands Struct/Value and explicit json_name fields,
    // while ignoring the SDK-internal action selected by the method above.
    const { action, ...fields } = message;
    if (action === 'ack_notification' && fields.ackToken !== undefined) {
      fields.ack_token ??= fields.ackToken;
      delete fields.ackToken;
    }
    const input = method.I.fromJson(fields, { ignoreUnknownFields: false });
    const abort = new AbortController();
    this.pending.set(key, abort);
    if (action === 'closeConnection') this.closingSession = true;
    const timeout = options.timeout ?? message.timeoutMs ?? 10000;
    // gRPC-Web transmits grpc-timeout but fetch has no local deadline. Bound
    // every request locally too, including fire-and-forget ACKs/heartbeats.
    const deadlineTimer = setTimeout(() => abort.abort(), timeout);
    deadlineTimer.unref?.();
    this.dispatch(method, input, message, abort, timeout).catch(error => {
      if (this.readyState !== 1 || abort.signal.aborted) return;
      this.emit('message', JSON.stringify({
        action, requestId: message.requestId, status: 'error',
        code: error.code || 'THREADIFY_RPC_ERROR', message: error.message || 'Threadify RPC failed'
      }));
      // A lost/expired session cannot safely be recreated and replayed. Let the
      // caller reconnect explicitly and retain ownership of idempotency keys.
      if (action === 'connect' || ['UNAUTHENTICATED', 'UNAVAILABLE'].includes(error.code)) this.fail(error);
    }).finally(() => { clearTimeout(deadlineTimer); this.pending.delete(key); });
  }

  async dispatch(method, input, message, abort, timeout) {
    const options = this.transport.mergeOptions({
      abort: abort.signal, timeout,
      meta: this.sessionId ? { 'x-threadify-session': this.sessionId } : {}
    });
    const result = await this.transport.unary(method, input, options);
    if (this.readyState !== 1 || abort.signal.aborted) return;
    const response = responseObject(result.response);
    response.action ??= message.action;
    if (message.requestId) response.requestId = message.requestId;
    else delete response.requestId;
    if (message.action === 'connect' && response.status === 'success') {
      if (!response.sessionId) throw new Error('Engine did not return a gRPC session ID');
      this.sessionId = response.sessionId;
      if (this.watch) await this.startWatch(timeout);
    }
    if (this.readyState === 1 && !abort.signal.aborted) this.emit('message', JSON.stringify(response));
  }

  async startWatch(timeout) {
    const method = this.methods.get('Watch');
    this.watchAbort = new AbortController();
    const call = this.transport.serverStreaming(method, method.I.create(), this.transport.mergeOptions({
      abort: this.watchAbort.signal, meta: { 'x-threadify-session': this.sessionId }
    }));
    // Observe every promise immediately; transport errors can reject headers,
    // trailers and status at the same time as the async response iterator.
    Promise.all([call.headers, call.status, call.trailers]).catch(error => {
      if (!this.closingSession && this.readyState === 1) this.fail(error);
    });
    let markReady;
    let rejectReady;
    const ready = new Promise((resolve, reject) => { markReady = resolve; rejectReady = reject; });
    this.readWatch(call, markReady).catch(error => {
      rejectReady(error);
      if (!this.closingSession && this.readyState === 1) this.fail(error);
    });
    let timer;
    try {
      await Promise.race([
        Promise.all([call.headers, ready]),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Threadify gRPC Watch connection timeout')), timeout); })
      ]);
    } finally { clearTimeout(timer); }
  }

  async readWatch(call, markReady) {
    let ready = false;
    for await (const response of call.responses) {
      if (this.readyState !== 1) break;
      const message = responseObject(response);
      if (!ready) {
        if (message.action !== 'ready' || message.status !== 'success') throw new Error('Engine did not acknowledge the gRPC event stream');
        ready = true;
        markReady();
      } else if (message.action !== 'ready') this.emit('message', JSON.stringify(message));
    }
    if (this.readyState === 1 && !this.closingSession) throw new Error('Threadify gRPC event stream ended');
  }

  cancelRequest(requestId) {
    this.pending.get(requestId)?.abort();
  }

  fail(error) {
    if (this.readyState === 3) return;
    this.emit('error', error);
    this.close();
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    for (const abort of this.pending.values()) abort.abort();
    this.pending.clear();
    this.watchAbort?.abort();
    this.transport.close?.();
    this.emit('close', 1000, 'Threadify gRPC connection closed');
  }
}
