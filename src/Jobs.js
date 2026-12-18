import { request } from './Wait.js';
import { invoke } from './ThreadStep.js';

const JOB_MARK = Symbol('threadify.appJob');
const definedJobNames = new Set();
let hasConnectedOnce = false;

/**
 * Mark that Threadify.connect() has been called in this process.
 * Defining steps afterwards emits a warning because they will not survive restarts.
 */
export function markSdkConnected() {
  hasConnectedOnce = true;
}

/**
 * Internal helper for unit tests running multiple scenarios in one process.
 */
export function _resetJobsForTesting() {
  definedJobNames.clear();
  hasConnectedOnce = false;
}

/**
 * Throw inside a triggered step to fail the run immediately without retrying.
 */
export class NonRetryableError extends Error {
  constructor(message = 'Non-retryable job error') {
    super(String(message));
    this.name = 'NonRetryableError';
    this.nonRetryable = true;
  }
}

/**
 * Parse a duration string ("5m", "30s", "1h30m") or positive ms number into ms.
 * @param {string|number|undefined|null} val
 * @param {string} label
 * @returns {number}
 */
export function parseDurationMs(val, label) {
  if (val === undefined || val === null || val === '') return 0;
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || val <= 0) {
      throw new TypeError(`${label} must be a positive number of milliseconds or duration string`);
    }
    return Math.floor(val);
  }
  if (typeof val !== 'string') {
    throw new TypeError(`${label} must be a duration string (e.g. "5m", "30s") or milliseconds`);
  }
  const trimmed = val.trim();
  if (!trimmed) return 0;
  const re = /(\d+)(ms|s|m|h|d)/g;
  let total = 0;
  let consumed = 0;
  let m;
  while ((m = re.exec(trimmed)) !== null) {
    if (m.index !== consumed) {
      throw new TypeError(`Invalid ${label} duration "${val}"`);
    }
    consumed = re.lastIndex;
    const n = parseInt(m[1], 10);
    switch (m[2]) {
      case 'ms': total += n; break;
      case 's': total += n * 1000; break;
      case 'm': total += n * 60 * 1000; break;
      case 'h': total += n * 60 * 60 * 1000; break;
      case 'd': total += n * 24 * 60 * 60 * 1000; break;
    }
  }
  if (consumed !== trimmed.length || total <= 0) {
    throw new TypeError(`Invalid ${label} duration "${val}"`);
  }
  return total;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.keys(value).forEach((k) => deepFreeze(value[k]));
  }
  return value;
}

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function normalizeJson(val, label) {
  if (val === undefined) return { hasValue: false, value: null };
  let serialized;
  try {
    serialized = JSON.stringify(val);
  } catch (err) {
    throw new NonRetryableError(`${label} must be plain JSON: ${err?.message || err}`);
  }
  if (serialized === undefined) {
    return { hasValue: false, value: null };
  }
  return { hasValue: true, value: JSON.parse(serialized) };
}

function buildThreadView(data = {}) {
  const steps = (data.steps || []).map((s) => deepFreeze(structuredClone ? structuredClone(s) : JSON.parse(JSON.stringify(s))));
  const refs = deepFreeze({ ...(data.refs || {}) });
  const rawParentId = data.parentId || refs['linkedThread:parent'];
  const parentId = typeof rawParentId === 'string' && rawParentId.trim() ? rawParentId.trim() : null;

  function latest(name) {
    for (let i = steps.length - 1; i >= 0; i--) {
      if (steps[i].name === name) return steps[i];
    }
    return null;
  }

  return Object.freeze({
    id: data.id || '',
    rulebook: data.rulebook || '',
    status: data.status || '',
    startedAt: data.startedAt || '',
    parentId,
    refs,
    tags: deepFreeze([...(data.tags || [])]),
    steps: Object.freeze(steps),
    step: latest,
    stepsNamed(name) {
      return steps.filter((s) => s.name === name);
    },
    has(name) {
      return latest(name) !== null;
    },
    succeeded(name) {
      const s = latest(name);
      return s !== null && s.status === 'success';
    },
  });
}

/** Register at startup. Only an Engine dispatch invokes the callback. */
export function triggeredStep(name, options) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new TypeError('triggeredStep() needs a non-empty name');
  }
  if (!options || typeof options !== 'object' || typeof options.run !== 'function') {
    throw new TypeError('Expected triggeredStep(name, { run, ... })');
  }
  const trimmed = name.trim();
  if (definedJobNames.has(trimmed)) {
    throw new Error(`Duplicate step name "${trimmed}" in this process`);
  }

  if (hasConnectedOnce) {
    console.warn(
      `[Threadify] Step "${trimmed}" was defined after Threadify.connect(); it won't survive a restart. Define it at module level and pass it in connect(..., { steps: [...] }).`
    );
  }

  const timeoutMs = parseDurationMs(options.timeout, 'timeout');
  let retryAttempts = 0;
  let retryBackoffMs = 0;
  if (options.retries !== undefined && options.retries !== null) {
    if (typeof options.retries !== 'object' || Array.isArray(options.retries)) {
      throw new TypeError(`Step "${trimmed}" retries must be an object { attempts?, backoff? }`);
    }
    if (options.retries.attempts !== undefined) {
      const att = Number(options.retries.attempts);
      if (!Number.isFinite(att) || att < 1 || Math.floor(att) !== att) {
        throw new TypeError(`Step "${trimmed}" retries.attempts must be a positive integer`);
      }
      retryAttempts = att;
    }
    if (options.retries.backoff !== undefined) {
      retryBackoffMs = parseDurationMs(options.retries.backoff, 'retries.backoff');
    }
  }

  let inputSchema;
  if (options.inputSchema !== undefined && options.inputSchema !== null) {
    const norm = normalizeJson(options.inputSchema, `Step "${trimmed}" inputSchema`);
    inputSchema = norm.value;
  }

  definedJobNames.add(trimmed);
  const def = {
    name: trimmed,
    description: typeof options.description === 'string' ? options.description : '',
    version: options.version !== undefined && options.version !== null ? String(options.version).trim() : '',
    inputSchema,
    timeoutMs,
    retryAttempts,
    retryBackoffMs,
    run: options.run,
  };
  Object.defineProperty(def, JOB_MARK, { value: true });
  return Object.freeze(def);
}

export function isAppJob(value) {
  return Boolean(value && typeof value === 'object' && value[JOB_MARK] === true);
}

/**
 * AppJobRunner manages app job registration, concurrency, execution,
 * step checkpointing, heartbeats, and graceful shutdown on a Connection.
 */
export class AppJobRunner {
  /**
   * @param {import('./Thread.js').Connection} connection
   */
  constructor(connection) {
    this.connection = connection;
    this.jobs = new Map(); // name -> jobDef
    this.concurrency = 10;
    this._inFlight = new Map(); // runId -> { leaseToken, jobName, promise, stopHeartbeat }
    this._draining = false;
  }

  /**
   * Register jobs with the Engine over the open gRPC connection.
   * @param {Array} jobs
   * @param {number} [concurrency=10]
   */
  async register(jobs, concurrency = 10) {
    if (!Array.isArray(jobs)) {
      throw new TypeError('steps must be an array of triggeredStep(...) definitions');
    }
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 100) {
      throw new TypeError('stepConcurrency must be an integer between 1 and 100');
    }
    const localMap = new Map();
    const specs = [];
    for (const def of jobs) {
      if (!isAppJob(def)) {
        throw new TypeError('Every entry in steps must be created with triggeredStep(name, { run })');
      }
      if (localMap.has(def.name)) {
        throw new Error(`Duplicate step name "${def.name}" passed to connect()`);
      }
      localMap.set(def.name, def);
      specs.push({
        name: def.name,
        description: def.description,
        version: def.version,
        inputSchema: def.inputSchema,
        timeoutMs: def.timeoutMs || undefined,
        retryAttempts: def.retryAttempts || undefined,
        retryBackoffMs: def.retryBackoffMs || undefined,
      });
    }

    this.concurrency = concurrency;
    this.jobs = localMap;

    if (specs.length === 0) {
      return [];
    }

    const res = await request(this.connection, {
      action: 'register_jobs',
      serviceName: this.connection.serviceName || undefined,
      concurrency: this.concurrency,
      jobs: specs,
    });
    return res.jobs || [];
  }

  /**
   * Handle a server-initiated `job_run` frame from the Engine.
   * @param {Object} msg
   */
  handleJobRun(msg) {
    const runId = msg.runId;
    const leaseToken = msg.leaseToken;
    const jobName = msg.job;
    if (!runId || !leaseToken || !jobName) return;

    if (this._draining) {
      this._sendRelease(runId, leaseToken, 'worker shutting down');
      return;
    }

    const def = this.jobs.get(jobName);
    if (!def) {
      this._sendFail(runId, leaseToken, `Worker does not have step "${jobName}" registered`, true);
      return;
    }

    if (this._inFlight.size >= this.concurrency) {
      this._sendRelease(runId, leaseToken, 'worker at concurrency limit');
      return;
    }

    const entry = {
      runId,
      leaseToken,
      jobName,
      leaseLost: false,
      heartbeatTimer: null,
      promise: null,
    };

    const hbMs = Number(msg.heartbeatIntervalMs) > 0 ? Number(msg.heartbeatIntervalMs) : 20000;
    entry.heartbeatTimer = setInterval(() => {
      if (entry.leaseLost || !this.connection.isConnected) return;
      request(this.connection, {
        action: 'job_heartbeat',
        runId,
        leaseToken,
      }, { timeout: 10000 }).catch((err) => {
        if (err?.response?.code === 'lease_lost') {
          entry.leaseLost = true;
          clearInterval(entry.heartbeatTimer);
        }
      });
    }, hbMs);
    entry.heartbeatTimer.unref?.();

    const stopHeartbeat = () => {
      if (entry.heartbeatTimer) {
        clearInterval(entry.heartbeatTimer);
        entry.heartbeatTimer = null;
      }
    };
    entry.stopHeartbeat = stopHeartbeat;

    const promise = this._executeRun(def, msg, entry)
      .finally(() => {
        stopHeartbeat();
        this._inFlight.delete(runId);
      });
    entry.promise = promise;
    this._inFlight.set(runId, entry);
  }

  async _executeRun(def, msg, entry) {
    const { runId, leaseToken } = entry;
    let stepSeq = -1; // Slot 0 is the registered step. Child checkpoints start at 1.

    const ctx = Object.freeze({
      runId,
      run: Object.freeze({
        id: runId,
        attempt: Number(msg.attempt || 1),
        version: msg.version !== undefined && msg.version !== null ? String(msg.version) : def.version,
      }),
      input: deepFreeze(msg.input ? JSON.parse(JSON.stringify(msg.input)) : {}),
      trigger: deepFreeze(
        msg.trigger
          ? JSON.parse(JSON.stringify(msg.trigger))
          : { rulebook: '', rulebookVersion: 0, rule: '', triggerType: '', eventId: '' }
      ),
      thread: buildThreadView(msg.thread || {}),
      step: async (name, fn, options) => {
        if (typeof name !== 'string' || !name.trim()) {
          throw new TypeError('ctx.step(name, fn) requires a non-empty step name');
        }
        if (typeof fn !== 'function') {
          throw new TypeError(`ctx.step("${name}", fn) requires a callback function`);
        }
        if (entry.leaseLost) {
          throw new Error('Job lease lost');
        }
        const trimmedName = name.trim();
        if (stepSeq >= 0 && trimmedName === def.name) {
          throw new NonRetryableError('A checkpoint cannot repeat its parent step name');
        }
        const seq = ++stepSeq;

        const loaded = await request(this.connection, {
          action: 'job_step_load',
          runId,
          leaseToken,
          seq,
          stepName: trimmedName,
        }, { timeout: 30000 });
        if (loaded.hit) {
          return loaded.result;
        }

        const rawResult = await fn();
        const norm = normalizeJson(rawResult, `step "${trimmedName}" result`);
        const normalizedRes = norm.value;

        const hasCustomContext = Boolean(options && typeof options.context === 'function');
        let contextVal;
        let wrappedResult = false;
        if (hasCustomContext) {
          const custom = options.context(normalizedRes);
          if (custom === undefined || custom === null) {
            contextVal = { ok: true };
          } else if (!isPlainObject(custom)) {
            throw new TypeError(`ctx.step("${trimmedName}") options.context() must return a plain object`);
          } else {
            contextVal = normalizeJson(custom, `step "${trimmedName}" context`).value;
          }
        } else if (rawResult === undefined) {
          contextVal = { ok: true };
          wrappedResult = true;
        } else if (isPlainObject(normalizedRes)) {
          contextVal = normalizedRes;
        } else {
          contextVal = { result: normalizedRes };
          wrappedResult = true;
        }

        let refsVal;
        if (options && typeof options.refs === 'function') {
          const r = options.refs(normalizedRes);
          if (r !== undefined && r !== null) {
            if (!isPlainObject(r)) {
              throw new TypeError(`ctx.step("${trimmedName}") options.refs() must return a string map`);
            }
            refsVal = {};
            for (const [k, v] of Object.entries(r)) {
              const trimmedKey = String(k).trim();
              if (!trimmedKey || v === undefined || v === null) continue;
              const lowerKey = trimmedKey.toLowerCase();
              if (lowerKey.startsWith('threadify.') || lowerKey.startsWith('linkedthread:')) {
                throw new Error(
                  `ctx.step("${trimmedName}") options.refs() cannot set reserved ref "${trimmedKey}"`
                );
              }
              refsVal[trimmedKey] = String(v);
            }
          }
        }

        const privateKeys =
          options && Array.isArray(options.privateKeys)
            ? options.privateKeys.map((k) => String(k))
            : undefined;

        await request(this.connection, {
          action: 'job_step_save',
          runId,
          leaseToken,
          seq,
          stepName: trimmedName,
          result: normalizedRes,
          context: contextVal,
          refs: refsVal,
          privateKeys,
          wrappedResult,
          hasCustomContext,
        }, { timeout: 30000 });

        return normalizedRes;
      },
    });

    try {
      // Reuse the named checkpoint if dispatch repeats after the result was saved.
      const event = { status: 'success', context: {} };
      const output = await ctx.step(def.name, () => invoke(
        scope => def.run(Object.freeze({ ...ctx, ...scope })),
        event, {}, () => {
          const message = event.threadify_metadata?.message;
          if (event.status === 'failed') throw new NonRetryableError(message || 'Step failed');
          if (event.status === 'error') throw new Error(message || 'Operation errored');
        }
      ), { context: () => ({ ...event.context, ...event.threadify_metadata }) });
      if (entry.leaseLost) return;
      const norm = normalizeJson(output, 'job result');
      const completeMsg = {
        action: 'job_complete',
        runId,
        leaseToken,
      };
      if (norm.hasValue) {
        completeMsg.result = norm.value;
      }
      entry.terminating = true;
      await request(this.connection, completeMsg, { timeout: 30000 });
    } catch (err) {
      if (entry.leaseLost || err?.response?.code === 'lease_lost') {
        entry.leaseLost = true;
        return;
      }
      const isNonRetryable = Boolean(
        err instanceof NonRetryableError ||
        err?.nonRetryable === true ||
        err?.name === 'NonRetryableError'
      );
      const message = err && err.message ? String(err.message) : String(err);
      entry.terminating = true;
      await this._sendFail(runId, leaseToken, message, !isNonRetryable);
    }
  }

  async _sendFail(runId, leaseToken, error, retryable) {
    if (!this.connection.isConnected) return;
    try {
      await request(this.connection, {
        action: 'job_fail',
        runId,
        leaseToken,
        error,
        retryable,
      }, { timeout: 10000 });
    } catch {
      // Connection dropped; Engine releases runs on disconnect.
    }
  }

  async _sendRelease(runId, leaseToken, reason) {
    if (!this.connection.isConnected) return;
    try {
      await request(this.connection, {
        action: 'job_release',
        runId,
        leaseToken,
        reason,
      }, { timeout: 5000 });
    } catch {
      // Best-effort; disconnect also releases the lease.
    }
  }

  /**
   * Graceful shutdown: stop taking new runs, wait up to graceMs for in-flight
   * runs to finish, and send job_release for any still running.
   * @param {number} [graceMs=5000]
   */
  async drain(graceMs = 5000) {
    this._draining = true;
    if (this._inFlight.size === 0) return;

    const pending = Array.from(this._inFlight.values()).map((e) => e.promise);
    if (graceMs > 0) {
      let timer;
      await Promise.race([
        Promise.allSettled(pending),
        new Promise((resolve) => {
          timer = setTimeout(resolve, graceMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }

    const remaining = Array.from(this._inFlight.values()).filter((e) => !e.terminating);
    if (remaining.length === 0) return;
    await Promise.allSettled(
      remaining.map(async (entry) => {
        entry.leaseLost = true;
        entry.stopHeartbeat?.();
        await this._sendRelease(entry.runId, entry.leaseToken, 'worker shutting down');
      })
    );
  }
}
