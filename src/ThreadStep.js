import { request, waitOptions, checkedValidation } from './Wait.js';

// A malformed SDK call must not turn into a recorded business error.
class StepInputError extends TypeError {}

function nonEmpty(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new StepInputError(`${name} must be a non-empty string`);
  }
  return value;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function threadFields(options, allowServiceName = false) {
  if (!isObject(options)) throw new StepInputError('thread options must be an object');
  const { label, rulebook, role, refs, tags } = options;
  for (const key of Object.keys(options)) {
    if (['label', 'rulebook', 'role'].includes(key) || (allowServiceName && key === 'serviceName')) {
      if (options[key] !== undefined) nonEmpty(options[key], key);
    } else if (key !== 'refs' && key !== 'tags') {
      throw new StepInputError(`Unknown thread option: ${key}`);
    }
  }
  if (refs !== undefined && (!isObject(refs) ||
      Object.entries(refs).some(([key, value]) => !key.trim() || typeof value !== 'string'))) {
    throw new StepInputError('refs must be an object with string values');
  }
  if (tags !== undefined && (!Array.isArray(tags) || tags.some(tag => typeof tag !== 'string' || !tag.trim()))) {
    throw new StepInputError('tags must be an array of non-empty strings');
  }
  return { label, rulebookName: rulebook, role, refs, tags };
}

// Preserve the existing FNV-1a key for repeated name + context reports.
function defaultKey({ stepName, context }) {
  const input = stepName + JSON.stringify(context, Object.keys(context).sort());
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

async function report(connection, event, timing) {
  event.finishedAt = new Date().toISOString();
  event.idempotencyKey ??= event.invocationId || defaultKey(event);
  const { threadKey, stepName, status, idempotencyKey, invocationId } = event;
  const result = { stepName, status, idempotencyKey, timestamp: event.finishedAt };
  if (threadKey) result.threadKey = threadKey;
  let reply;
  try {
    reply = await request(connection, event, timing);
  } catch (error) {
    if (error.isDuplicate && !event.waitFor) {
      return { ...result, threadId: event.threadId ?? error.response?.threadId ?? null, duplicate: true };
    }
    error.idempotencyKey = idempotencyKey;
    if (invocationId) error.invocationId = invocationId;
    if (threadKey) {
      error.threadKey = threadKey;
      if (error.response?.message === 'Thread ID is required') {
        error.code = 'THREADIFY_UNSUPPORTED_ENGINE';
        error.message = 'This Engine does not accept threadKey on steps. Upgrade the Engine.';
      }
    }
    throw error;
  }
  result.threadId = event.threadId ?? reply.threadId;
  result.stepId = reply.stepId;
  if (event.waitFor) {
    if (!reply.stepId) throw new Error('Engine did not return a step event ID');
    try { result.validation = checkedValidation(reply.validation, reply.stepId); }
    catch (error) { error.stepId = reply.stepId; throw error; }
  }
  return result;
}

function addChild(event, name, payload, status) {
  if (status !== 'success' && status !== 'failed') {
    throw new StepInputError('Sub-step status must be either "success" or "failed"');
  }
  event.subSteps ??= [];
  event.subSteps.push({ name: nonEmpty(name, 'Sub-step name'), status, payload, recordedAt: new Date().toISOString() });
}

// A child shares the callback lifecycle but only contributes a payload to its
// parent. It cannot emit its own report or request validation independently.
async function runChild(parent, name, fn) {
  nonEmpty(name, 'Sub-step name');
  if (typeof fn !== 'function') throw new StepInputError('Expected a sub-step callback');
  const child = { status: 'success', context: {} };
  const started = performance.now();
  return invoke(fn, child, {}, () => {
    // A detached child cannot append to an already dispatched event.
    if (parent.finishedAt) return;
    const payload = { duration: Math.round(performance.now() - started) };
    if (child.threadify_metadata?.message) payload.message = child.threadify_metadata.message;
    if (Object.keys(child.context).length) payload.context = child.context;
    addChild(parent, name.trim(), payload, child.status === 'success' ? 'success' : 'failed');
  });
}

async function invoke(fn, event, methods, finish) {
  let active = true;
  const local = method => (...args) => {
    if (!active) throw new Error('This step has already finished');
    return method(...args);
  };
  function mark(status, data) {
    if (data !== undefined && typeof data !== 'string' && !isObject(data)) {
      throw new StepInputError('Expected a message string or metadata object');
    }
    event.status = status;
    if (!data) delete event.threadify_metadata;
    else event.threadify_metadata = typeof data === 'string' ? { message: data } : { ...data };
  }
  const ctx = {
    success: local(data => mark('success', data)),
    failed: local(data => mark('failed', data)),
    error: local(data => mark('error', data)),
    addContext: local((data, ...extra) => {
      if (!isObject(data)) throw new StepInputError('Context data must be an object');
      if (extra.length) throw new StepInputError('addContext takes one argument: Threadify has no private context');
      for (const [key, value] of Object.entries(data)) event.context[key] = String(value);
    }),
  };
  for (const [name, method] of Object.entries(methods)) ctx[name] = local(method);
  let result;
  Object.defineProperty(ctx, 'result', { get: () => result });
  let value;
  try {
    value = fn(ctx);
    if (typeof value?.then === 'function') value = await value;
  } catch (error) {
    active = false;
    if (error instanceof StepInputError) throw error;
    if (event.status === 'success' || !event.threadify_metadata?.message) {
      event.threadify_metadata = { message: 'Operation errored' };
    }
    event.status = 'error';
    try { result = await finish(); }
    catch (reportError) {
      // Preserve exceptions, including frozen objects and primitive throws.
      try { Object.defineProperty(error, 'reportError', { value: reportError }); } catch {}
    }
    throw error;
  }
  active = false;
  // Reporting is outside the callback catch. A transport error must never
  // generate a second event or change the operation's outcome.
  result = await finish();
  return value;
}

async function runStep(thread, name, fn) {
  const stepName = nonEmpty(name, 'Step name').trim();
  if (typeof fn !== 'function') throw new StepInputError('Expected a step callback');
  const { connection, threadId, threadKey } = thread;
  if (!connection.isConnected) throw new Error('Not connected. Call Threadify.connect() first.');
  const event = {
    action: 'recordThreadEvent', ...(threadId ? { threadId } : { threadKey }),
    stepName, startedAt: new Date().toISOString(), serviceName: connection.serviceName,
    context: {}, status: 'success'
  };
  // Claim at entry so overlapping callbacks cannot consume each other's grants.
  // The address on the wire remains exactly the one supplied by the caller.
  const owner = threadId ? thread : connection._grantsByKey.get(threadKey);
  const grant = owner?._takeGrant?.(stepName);
  if (grant) event.invocationId = grant.invocationId;
  let timing;
  connection._runningSteps++;
  return invoke(fn, event, {
    idempotencyKey(key) { event.idempotencyKey = nonEmpty(key, 'Idempotency key'); },
    serviceName(name) { event.serviceName = nonEmpty(name, 'Service name'); },
    thread(options) {
      if (threadId) throw new StepInputError('Thread defaults require a thread key');
      event.thread = threadFields(options);
    },
    waitFor(options = {}) {
      if (!isObject(options)) throw new StepInputError('Expected wait options');
      try { timing = waitOptions(options); }
      catch (error) { throw new StepInputError(error.message); }
      event.waitFor = true;
      event.timeoutMs = Math.ceil(timing.timeout);
    },
    subStep(name, payload = {}, status = 'success') { addChild(event, name, payload, status); },
    step(name, callback) { return runChild(event, name, callback); },
  }, () => report(connection, event, timing)).finally(() => { connection._runningSteps--; });
}

export { runStep, invoke };
