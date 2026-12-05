import { request, waitForDecision, waitError, invocationID, waitOptions, checkedValidation } from './Wait.js';
import { ThreadStep } from './ThreadStep.js';
import { Notification } from './Notification.js';
import { DataRetriever, ArchivedThread, ArchivedStep } from './DataRetriever.js';
import { ThreadifySpanExporter } from './OtelSpanExporter.js';
import { CAN_QUERY, SHOULD_QUERY, NEXT_QUERY, decisionCandidate } from './Decisions.js';

/**
 * Rulebooks name thread events with a "$" ("$thread.completed"). Accept that
 * spelling too, so the same name works in rules and in subscribe().
 * @param {string} event
 * @returns {string}
 */
function normalizeEvent(event) {
  return typeof event === 'string' && event.startsWith('$thread.') ? event.slice(1) : event;
}

/**
 * Connection - Represents a WebSocket connection to Threadify Engine
 */
export class Connection {
  constructor(ws, apiKey, serviceName = null, graphqlUrl = null, debug = false, maxInFlight = 10) {
    this.ws = ws;
    this.apiKey = apiKey;
    this.serviceName = serviceName;
    this.graphqlUrl = graphqlUrl;
    this.debug = debug;
    this.maxInFlight = maxInFlight; // Maximum unACKed notifications
    this.isConnected = false;
    this.activeThreads = new Map(); // Map of threadId -> thread info
    this.threads = new Map(); // Map of threadId -> ThreadInstance (for notification routing)

    // Global notification handlers (step-specific) - v2.0.0 API
    // Maps event pattern to stepName to handlers
    // e.g., 'step.success' -> 'order_placed' -> [handler1, handler2]
    this.notificationHandlers = new Map();

    this.processedNotifications = new Set(); // Track processed notification IDs
    this.maxProcessedSize = 10000; // Prevent memory leak
    this._dataRetriever = null; // Lazy-initialized DataRetriever
    this._activeSubscriptions = new Map(); // Track active subscriptions for merging
    this._pendingResponseHandlers = []; // FIFO queue for response handlers
    this._heartbeatInterval = null;

    this._setupNotificationListener();
    this._startHeartbeat();
  }

  /**
   * Debug logging utility
   * @private
   * @param {...any} args - Arguments to log
   */
  _debugLog(...args) {
    if (this.debug) {
      console.log('[DEBUG]', ...args);
    }
  }

  /**
   * Get lazy initialized DataRetriever instance
   * @private
   * @returns {DataRetriever} - DataRetriever instance
   */
  _getDataRetriever() {
    if (!this._dataRetriever) {
      if (!this.graphqlUrl) {
        throw new Error('GraphQL URL not configured. In the browser, pass graphqlUrl (your same-origin proxy) to ThreadifyBrowser.connect().');
      }

      this._dataRetriever = new DataRetriever(this.graphqlUrl, this.apiKey);
    }
    return this._dataRetriever;
  }

  /**
   * Get archived thread by ID
   * @param {string} threadId - Thread ID
   * @returns {Promise<ArchivedThread>} - Archived thread
   */
  async getThread(threadId) {
    return this._getDataRetriever().getThread(threadId);
  }

  /**
   * Get archived thread by reference
   * @param {Object} refQuery - Exactly one ref pair, e.g. {order_id: 'ORD-1001'}
   * @returns {Promise<ArchivedThread|null>} - First match or null
   */
  async getThreadByRef(refQuery) {
    return this._getDataRetriever().getThreadByRef(refQuery);
  }

  /**
   * Get multiple threads by reference
   * @param {Object} refQuery - Exactly one ref pair, e.g. {order_id: 'ORD-1001'}
   * @returns {Promise<ArchivedThread[]>} - Array of archived threads
   */
  async getThreadsByRef(refQuery, options = {}) {
    return this._getDataRetriever().getThreadsByRef(refQuery, options);
  }


  /**
   * Get validation results for a thread
   * @param {string} threadId - Thread ID
   * @param {string} stepName - Optional step name filter
   * @returns {Promise<Array>} - Validation results
   */
  async getValidationResults(threadId, stepName = null) {
    return this._getDataRetriever().getValidationResults(threadId, stepName);
  }

  /**
   * Get thread chain starting from any thread
   * @param {string} startThreadId - Starting thread ID (can be any thread in the chain)
   * @param {number} maxDepth - Maximum depth to traverse downward (default: 3)
   * @returns {Promise<Array<ArchivedThread>>} - Thread chain from starting thread to descendants
   */
  async getThreadChain(startThreadId, maxDepth = 3) {
    return this._getDataRetriever().getThreadChain(startThreadId, maxDepth);
  }

  /**
   * Create or resume a thread by its application-owned key.
   * Options describe creation defaults. Resuming preserves the stored contract
   * version, label and refs; an explicitly conflicting contract is rejected.
   */
  async thread(threadKey, options = {}) {
    if (typeof threadKey !== 'string' || !threadKey.trim()) {
      throw new TypeError('threadKey must be a non-empty string');
    }
    threadKey = threadKey.trim();
    if (new TextEncoder().encode(threadKey).length > 1024) {
      throw new TypeError('threadKey exceeds 1024 bytes');
    }
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('thread options must be an object');
    }
    const allowedOptions = new Set(['label', 'contract', 'serviceName', 'role', 'refs', 'tags']);
    for (const name of Object.keys(options)) {
      if (!allowedOptions.has(name)) throw new TypeError(`Unknown thread option: ${name}`);
    }
    for (const name of ['label', 'contract', 'serviceName', 'role']) {
      if (options[name] !== undefined && (typeof options[name] !== 'string' || !options[name].trim())) {
        throw new TypeError(`${name} must be a non-empty string when supplied`);
      }
    }
    if (options.refs !== undefined && (!options.refs || typeof options.refs !== 'object' || Array.isArray(options.refs) ||
        Object.entries(options.refs).some(([key, value]) => !key.trim() || typeof value !== 'string'))) {
      throw new TypeError('refs must be an object with string values');
    }
    if (options.tags !== undefined && (!Array.isArray(options.tags) || options.tags.some(tag => typeof tag !== 'string' || !tag.trim()))) {
      throw new TypeError('tags must be an array of non-empty strings');
    }
    if (!this.isConnected) throw new Error('Not connected. Call Threadify.connect() first.');
    const response = await request(this, {
      action: 'thread', threadKey,
      label: options.label, contractName: options.contract,
      serviceName: options.serviceName || this.serviceName,
      refs: options.refs, tags: options.tags, role: options.role,
    });
    if (!response.threadId || response.threadKey !== threadKey) {
      throw new Error('Engine returned an invalid thread identity');
    }
    const thread = this.threads.get(response.threadId) ||
      new ThreadInstance(this, response.threadId, response.contractId || null, null, null, response.refs || {});
    Object.assign(thread, {
      threadKey: response.threadKey, label: response.label || '',
      contractId: response.contractId || null, contractName: response.contractName || null,
      contractVersion: response.contractVersion ?? null,
      refs: response.refs || {}, tags: response.tags || [],
    });
    this.threads.set(response.threadId, thread);
    return thread;
  }

  /**
   * Record one step on the thread named by threadKey. The Engine creates or
   * resumes the thread and records the step in a single message, so a thread
   * can never be left without the step that caused it (for example when the
   * process closes between thread() and step()).
   *
   * @param {string} threadKey - Application-owned thread key
   * @param {string} stepName - Step name
   * @param {Object} [options]
   * @param {'success'|'failed'|'error'} [options.status='success']
   * @param {Object} [options.context] - Step context (values sent as strings)
   * @param {string|Object} [options.message] - Message or data, as for step.success()
   * @param {string} [options.idempotencyKey] - Defaults to the step name + context hash
   * @param {string} [options.serviceName] - Defaults to the connection's service name
   * @param {Object} [options.thread] - Creation defaults: label, contract, role, refs, tags
   * @param {boolean} [options.waitFor] - Wait for validation, as for step.success()
   * @param {number} [options.timeout] - Response deadline in ms (default 10000)
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<Object>} Step result, including the resolved threadId
   */
  async record(threadKey, stepName, options = {}) {
    if (typeof threadKey !== 'string' || !threadKey.trim()) {
      throw new TypeError('threadKey must be a non-empty string');
    }
    threadKey = threadKey.trim();
    if (new TextEncoder().encode(threadKey).length > 1024) {
      throw new TypeError('threadKey exceeds 1024 bytes');
    }
    if (typeof stepName !== 'string' || !stepName.trim()) {
      throw new TypeError('stepName must be a non-empty string');
    }
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('record options must be an object');
    }
    const allowedOptions = new Set(['status', 'context', 'message', 'idempotencyKey', 'serviceName', 'thread', 'waitFor', 'timeout', 'signal']);
    for (const name of Object.keys(options)) {
      if (!allowedOptions.has(name)) throw new TypeError(`Unknown record option: ${name}`);
    }
    const status = options.status ?? 'success';
    if (!['success', 'failed', 'error'].includes(status)) {
      throw new TypeError("status must be 'success', 'failed' or 'error'");
    }
    const threadOptions = options.thread ?? {};
    if (!threadOptions || typeof threadOptions !== 'object' || Array.isArray(threadOptions)) {
      throw new TypeError('thread options must be an object');
    }
    const allowedThread = new Set(['label', 'contract', 'role', 'refs', 'tags']);
    for (const name of Object.keys(threadOptions)) {
      if (!allowedThread.has(name)) throw new TypeError(`Unknown thread option: ${name}`);
    }
    for (const name of ['label', 'contract', 'role']) {
      if (threadOptions[name] !== undefined && (typeof threadOptions[name] !== 'string' || !threadOptions[name].trim())) {
        throw new TypeError(`${name} must be a non-empty string when supplied`);
      }
    }
    if (threadOptions.refs !== undefined && (!threadOptions.refs || typeof threadOptions.refs !== 'object' || Array.isArray(threadOptions.refs) ||
        Object.entries(threadOptions.refs).some(([key, value]) => !key.trim() || typeof value !== 'string'))) {
      throw new TypeError('refs must be an object with string values');
    }
    if (threadOptions.tags !== undefined && (!Array.isArray(threadOptions.tags) || threadOptions.tags.some(tag => typeof tag !== 'string' || !tag.trim()))) {
      throw new TypeError('tags must be an array of non-empty strings');
    }
    if (this._browserSession) {
      throw new Error('record() is not available in browser sessions; use thread() then step()');
    }
    if (!this.isConnected) throw new Error('Not connected. Call Threadify.connect() first.');

    // Build the event exactly as thread.step(...).success() would.
    const step = new ThreadStep(stepName.trim(), { threadId: null, connection: this }, options.serviceName || this.serviceName);
    if (options.context !== undefined) step.addContext(options.context);
    if (options.idempotencyKey !== undefined) step.idempotencyKey(options.idempotencyKey);
    step._finalize(status, options.message ?? '');
    const { threadId: _unused, ...event } = step.event;
    const thread = {
      label: threadOptions.label, contractName: threadOptions.contract, role: threadOptions.role,
      refs: threadOptions.refs, tags: threadOptions.tags,
    };
    const hasThreadOptions = Object.values(thread).some(value => value !== undefined);
    const timing = { timeout: options.timeout, signal: options.signal };
    const message = {
      ...event,
      threadKey,
      ...(hasThreadOptions ? { thread } : {}),
      ...(options.waitFor ? { waitFor: true, timeoutMs: Math.ceil(waitOptions(timing).timeout) } : {}),
    };

    let acknowledgement;
    try {
      acknowledgement = await request(this, message, timing);
    } catch (error) {
      error.idempotencyKey ??= event.idempotencyKey;
      error.threadKey ??= threadKey;
      if (error.isDuplicate && !options.waitFor) {
        return {
          stepName: event.stepName, threadId: error.response?.threadId ?? null, threadKey, status,
          idempotencyKey: event.idempotencyKey, timestamp: event.finishedAt || event.startedAt, duplicate: true,
        };
      }
      if (error.response?.message === 'Thread ID is required') {
        error.message = 'This Engine does not accept threadKey on steps; upgrade the Engine or use thread() then step()';
      }
      throw error;
    }
    let validation;
    if (options.waitFor) {
      if (!acknowledgement.stepId) throw new Error('Engine did not return a step event ID');
      try { validation = checkedValidation(acknowledgement.validation, acknowledgement.stepId); }
      catch (error) { error.stepId = acknowledgement.stepId; throw error; }
    }
    return {
      stepId: acknowledgement.stepId,
      ...(validation ? { validation } : {}),
      stepName: event.stepName,
      threadId: acknowledgement.threadId,
      threadKey,
      status,
      idempotencyKey: event.idempotencyKey,
      timestamp: event.finishedAt || event.startedAt,
    };
  }


  /**
   * Start a new thread (returns a ThreadInstance)
   * @deprecated Use connection.thread(threadKey, options) to create or resume.
   * @param {...any} args - Variable arguments:
   *   - start() - Non-contract workflow
   *   - start(label) - Non-contract with label
   *   - start(label, { serviceName, refs }) - Non-contract with options
   *   - start(label, contractName) - Contract workflow
   *   - start(label, contractName, { serviceName, refs }) - Contract with options
   *   - start(label, null, { serviceName, refs }) - Non-contract with options (explicit)
   * @returns {Promise<ThreadInstance>} - Returns a ThreadInstance for fluent API
   */
  async start(...args) {
    if (!this.isConnected) {
      throw new Error('Not connected. Call Threadify.connect() first.');
    }

    let contractName = null;
    let serviceName = null;
    let options = {};

    if (args.length === 0) {
      // start() -> non-contract
    } else if (args.length === 1) {
      // start(label) -> non-contract with label
      options = { label: args[0] };
    } else if (args.length === 2) {
      if (typeof args[1] === 'object' && args[1] !== null) {
        // start(label, { serviceName, refs }) -> non-contract with options
        options = { label: args[0], ...args[1] };
        serviceName = args[1].serviceName || null;
      } else if (typeof args[1] === 'string') {
        // start(label, contractName) -> contract
        options = { label: args[0] };
        contractName = args[1];
      } else {
        throw new Error('Second argument must be a contract name (string) or options (object)');
      }
    } else if (args.length === 3) {
      // start(label, contractName|null, { serviceName, refs })
      options = { label: args[0], ...args[2] };
      contractName = args[1] || null;
      serviceName = args[2] ? args[2].serviceName : null;
    } else {
      throw new Error('Invalid arguments. Use start(), start(label), start(label, options), start(label, contractName), or start(label, contractName, options)');
    }

    // Validate parameters
    if (contractName && typeof contractName !== 'string') {
      throw new Error('Contract name must be a string');
    }
    if (serviceName && typeof serviceName !== 'string') {
      throw new Error('Service name must be a string');
    }
    if (options && typeof options !== 'object') {
      throw new Error('Options must be an object');
    }
    if (options && options.tags !== undefined) {
      if (!Array.isArray(options.tags) || options.tags.some(t => typeof t !== 'string' || !t.trim())) {
        throw new Error('options.tags must be an array of non-empty strings');
      }
    }

    return new Promise((resolve, reject) => {
      const message = {
        action: 'startThread',
        contractName,
        refs: {
          serviceName: serviceName || this.serviceName
        }
      };

      // Add label to refs if provided
      if (options && options.label) {
        message.refs.label = options.label;
      }

      // Add any custom refs if provided
      if (options && options.refs && typeof options.refs === 'object') {
        Object.assign(message.refs, options.refs);
      }

      // Add tags if provided
      if (options && Array.isArray(options.tags) && options.tags.length > 0) {
        message.tags = options.tags;
      }

      // Only include role for contract-based workflows
      if (contractName) {
        // Extract role from service name (e.g., "merchant-service" -> "merchant")
        const effectiveServiceName = serviceName || this.serviceName;
        message.role = effectiveServiceName ? effectiveServiceName.replace(/-service$/, '') : 'participant';
      }

      // Set up one-time listener for response
      const responseHandler = (data) => {
        this._debugLog('[start] Response handler called with:', data.action, data.status);
        if (data.action === 'startThread') {
          if (data.status === 'success') {
            const threadInstance = new ThreadInstance(this, data.threadId, contractName, null, null, {});
            threadInstance.threadKey = data.threadKey;
            threadInstance.contractName = data.contractName || contractName;
            threadInstance.contractVersion = data.contractVersion ?? null;
            threadInstance.label = data.label || options.label || '';
            threadInstance.refs = data.refs || {};
            threadInstance.tags = (options && Array.isArray(options.tags)) ? [...options.tags] : [];
            // Register thread for notification routing
            this.threads.set(data.threadId, threadInstance);
            this._debugLog(`Thread started: ${data.threadId}`);
            resolve(threadInstance);
          } else {
            this._debugLog('[start] Failed:', data.message);
            reject(new Error(data.message || 'Failed to start thread'));
          }
          return true;
        }
        this._debugLog('[start] Ignoring message with action:', data.action);
        return false;
      };

      this._debugLog('[start] Setting up response handler and sending message:', message);
      this._onceResponse(responseHandler, reject);
      this._send(message);
    });
  }

  /**
   * Internal method to record events (called by ThreadStep)
   * @private
   */
  _recordEvent(eventData) {
    if (!this.threadId) {
      console.warn('No thread selected. Call connection.thread(threadKey) first.');
      return;
    }

    const message = {
      action: 'recordThreadEvent',
      ...eventData
    };

    this._send(message);
  }

  /**
   * Get a step by name
   * @param {string} stepName - Name of the step
   * @returns {ThreadStep|undefined} - The step if found
   */
  getStep(stepName) {
    return this.steps.get(stepName);
  }

  /**
   * Get all steps
   * @returns {Array<ThreadStep>} - Array of all steps
   */
  getAllSteps() {
    return Array.from(this.steps.values());
  }

  /**
   * Close the thread connection
   */
  async close(options = {}) {
    if (this.ws.readyState === 3) return;
    const timeout = options?.timeout ?? 5000;
    if (!Number.isFinite(timeout) || timeout < 0) {
      throw new TypeError('close timeout must be a non-negative number of milliseconds');
    }
    // Let requests already sent (thread(), step reports, waits) get their
    // replies before asking the Engine to close, bounded by the timeout.
    await this._drainPending(timeout);
    if (this.ws.readyState !== 1) {
      this.isConnected = false;
      if (this.ws.readyState !== 3) this.ws.close();
      return;
    }
    return new Promise((resolve) => {
      const message = { action: 'closeConnection' };
      let timer;
      const finish = () => {
        clearTimeout(timer);
        this.isConnected = false;
        if (this.ws.readyState !== 3) this.ws.close();
        resolve();
      };

      const responseHandler = (data) => {
        if (data.action === 'closeConnection') {
          finish(); // Close WebSocket immediately after receiving response
          return true;
        }
        return false;
      };

      // An Engine that never answers must not hold shutdown open.
      timer = setTimeout(() => {
        const i = this._pendingResponseHandlers.indexOf(responseHandler);
        if (i >= 0) this._pendingResponseHandlers.splice(i, 1);
        finish();
      }, Math.max(timeout, 1000));
      timer.unref?.();
      this._onceResponse(responseHandler, finish);
      try {
        this._send(message);
      } catch {
        finish();
      }
    });
  }

  /**
   * Resolve once no request is awaiting a reply, or when the timeout passes.
   * Polling runs on timers, so promise continuations that send follow-up
   * messages (for example a step after its thread() reply) are seen too.
   * @private
   */
  _drainPending(timeout) {
    const deadline = Date.now() + timeout;
    return new Promise((resolve) => {
      const check = () => {
        if (this._pendingResponseHandlers.length === 0 || this.ws.readyState !== 1 || Date.now() >= deadline) {
          resolve();
          return;
        }
        setTimeout(check, 10);
      };
      // Start after the current turn so continuations already queued can send.
      setTimeout(check, 0);
    });
  }

  /**
   * Create an OpenTelemetry SpanExporter connected to this thread instance
   * @param {Object} options - Exporter options
   * @param {string[]} [options.refs=[]] - Array of attribute keys to map to Threadify refs
   * @returns {ThreadifySpanExporter} - OTel SpanExporter instance
   */
  createSpanExporter(options = {}) {
    return new ThreadifySpanExporter(this, options);
  }

  /**
   * Send subscription to server (internal)
   * @private
   */
  _sendSubscription(stepName, eventTypes) {
    if (!this.isConnected) {
      console.warn('[Thread] Cannot subscribe - not connected');
      return;
    }

    const existing = this._activeSubscriptions.get(stepName) || [];
    const merged = [...new Set([...existing, ...eventTypes])];

    // Only send if changed
    if (JSON.stringify(existing.sort()) !== JSON.stringify(merged.sort())) {
      this._send({
        action: 'subscribe',
        stepName: stepName,
        eventTypes: merged
      });

      this._activeSubscriptions.set(stepName, merged);
    }
  }

  /**
   * Send unsubscription to server (internal)
   * @private
   */
  _sendUnsubscription(stepName) {
    if (!this.isConnected) return;

    this._send({
      action: 'unsubscribe',
      stepName: stepName
    });

    this._activeSubscriptions.delete(stepName);
  }

  /**
   * Resubscribe to all active subscriptions (for reconnection)
   * @private
   */
  _resubscribeAll() {
    for (const [stepName, eventTypes] of this._activeSubscriptions.entries()) {
      this._send({
        action: 'subscribe',
        stepName: stepName,
        eventTypes: eventTypes
      });
    }
  }

  /**
   * Internal method to send messages
   * @private
   */
  _send(message) {
    try {
      if (this.ws.readyState !== 1) throw connectionClosedError();
      this.ws.send(JSON.stringify(message));
    } catch (error) {
      this._rejectPending(error);
      throw error;
    }
  }

  /**
   * Internal method to set up one-time response handler
   * Uses a centralized FIFO dispatcher to prevent race conditions
   * when multiple requests are in flight.
   * @private
   */
  _onceResponse(handler, reject) {
    handler.reject = reject;
    this._pendingResponseHandlers.push(handler);
  }

  /** Reject every unsettled operation when transport failure makes its outcome unknown. */
  _rejectPending(error) {
    const pending = this._pendingResponseHandlers.splice(0);
    for (const handler of pending) handler.reject?.(error);
  }

  /**
   * Get thread ID
   * @returns {string|null} - Current thread ID
   */
  getThreadId() {
    return this.threadId;
  }

  /**
   * Get contract ID
   * @returns {string|null} - Current contract ID
   */
  getContractId() {
    return this.contractId;
  }

  /**
   * Register a notification handler for specific events (v2.0.0 API)
   * Supports both 2-param (thread-level) and 3-param (step-level) signatures
   * @param {string} event - Event pattern: 'thread.cancelled', 'thread.completed', 'step.success', 'rule.violated', etc.
   * @param {string|Function} stepNameOrHandler - Step name (3-param) or handler function (2-param)
   * @param {Function} [handler] - Handler function (only for 3-param signature)
   * @returns {Connection} - Returns this for chaining
   * 
   * @example
   * // Thread-level events (2 params)
   * thread.subscribe('thread.completed', (notif) => { ... });
   * thread.subscribe('thread.cancelled', (notif) => { ... });
   * thread.subscribe('thread.*', (notif) => { ... }); // All thread events
   * thread.subscribe('$thread.completed', (notif) => { ... }); // Same as 'thread.completed' (rulebook spelling)
   * 
   * // Step-level events (3 params)
   * thread.subscribe('step.success', 'order_placed', (notif) => { ... });
   * thread.subscribe('step.failed', 'order_placed', (notif) => { ... });
   * thread.subscribe('rule.violated', 'order_placed', (notif) => { ... });
   * thread.subscribe('rule.passed', 'order_placed', (notif) => { ... });
   * 
   * // Wildcards
   * thread.subscribe('step.*', 'order_placed', (notif) => { ... }); // All step events for this step
   * thread.subscribe('*', 'order_placed', (notif) => { ... });      // All events for this step
   */
  subscribe(event, stepNameOrHandler, handler) {
    event = normalizeEvent(event);
    // Determine if this is 2-param (thread-level) or 3-param (step-level) signature
    let stepName;
    let actualHandler;

    if (typeof stepNameOrHandler === 'function') {
      // 2-param signature: on(event, handler)
      // Thread-level events - use 'global' for stepName
      stepName = 'global';
      actualHandler = stepNameOrHandler;
    } else {
      // 3-param signature: on(event, stepName, handler)
      stepName = stepNameOrHandler || 'global';
      actualHandler = handler;
    }

    if (typeof actualHandler !== 'function') {
      throw new Error('Handler must be a function');
    }

    // Parse event to get source and type for NATS subscription
    const [source, type] = this._parseEvent(event);

    // Build event types array for subscription
    const eventTypes = this._buildEventTypes(source, type);

    // Send subscription to server
    this._sendSubscription(stepName, eventTypes);

    // Store handler
    const handlerKey = `${event}:${stepName}`;
    if (!this.notificationHandlers.has(handlerKey)) {
      this.notificationHandlers.set(handlerKey, []);
    }
    this.notificationHandlers.get(handlerKey).push(actualHandler);

    return this;
  }

  /**
   * Unsubscribe from notification events
   * Supports both 1-param (thread-level) and 2-param (step-level) signatures
   * @param {string} event - Event pattern
   * @param {string} [stepName] - Step name (optional, defaults to empty string for thread-level)
   * @returns {Connection} - Returns this for chaining
   * 
   * @example
   * // Thread-level events (1 param)
   * thread.off('thread.cancelled');
   * thread.off('thread.*');
   * 
   * // Step-level events (2 params)
   * thread.off('step.success', 'order_placed');
   */
  unsubscribe(event, stepName = '') {
    event = normalizeEvent(event);
    const handlerKey = `${event}:${stepName}`;
    this.notificationHandlers.delete(handlerKey);

    // Check if any handlers remain for this step
    const hasHandlers = Array.from(this.notificationHandlers.keys())
      .some(key => key.endsWith(`:${stepName}`));

    if (!hasHandlers) {
      this._sendUnsubscription(stepName);
    }

    return this;
  }

  /**
   * Parse event string into source and type
   * @private
   * @param {string} event - Event pattern like 'step.success' or 'rule.violated'
   * @returns {[string, string]} - [source, type]
   * 
   * Examples:
   *   'step.success' → ['step', 'success']
   *   'rule.violated' → ['rule', 'violated']
   *   'step.*' → ['step', '*']
   *   '*' → ['*', '*']
   */
  _parseEvent(event) {
    // Split on dot - no translation needed, engine uses step/rule directly
    const parts = event.split('.');

    return [
      parts[0] || '*',  // source: step | rule | thread | *
      parts[1] || '*'   // type: success | failed | passed | violated | *
    ];
  }

  /**
   * Build event types array for subscription based on source and type
   * @private
   * @param {string} source - Source: step | rule | thread | *
   * @param {string} type - Type: success | failed | passed | violated | *
   * @returns {string[]} - Array of event types for subscription
   */
  _buildEventTypes(source, type) {
    const eventTypes = [];

    // Handle wildcards
    if (source === '*' && type === '*') {
      // Subscribe to all events
      return ['step.success', 'step.failed', 'rule.passed', 'rule.violated'];
    }

    if (source === 'step' && type === '*') {
      return ['step.success', 'step.failed'];
    }

    if (source === 'rule' && type === '*') {
      return ['rule.passed', 'rule.violated'];
    }

    // Specific event
    return [`${source}.${type}`];
  }

  /**
   * Setup notification listener for WebSocket messages
   * Centralized dispatcher: routes responses FIFO to pending handlers,
   * then falls through to notification handling.
   * @private
   */
  _setupNotificationListener() {
    this.ws.on('message', (data) => {
      try {
        const message = JSON.parse(data.toString());

        // First: dispatch to pending response handlers (FIFO)
        let consumed = false;
        for (let i = 0; i < this._pendingResponseHandlers.length; i++) {
          try {
            const handled = this._pendingResponseHandlers[i](message);
            if (handled !== false) {
              this._pendingResponseHandlers.splice(i, 1);
              consumed = true;
              break;
            }
          } catch (e) {
            console.error('[Connection] Response handler error:', e);
            this._pendingResponseHandlers.splice(i, 1);
            i--;
          }
        }

        // If no response handler consumed it, handle notifications
        if (!consumed) {
          // Handle single notification (push-based with ackToken)
          if (message.action === 'notification') {
            this._handleNotification(message.notification, message.ackToken);
          }

          // Handle notification batch
          if (message.action === 'notification_batch') {
            message.notifications.forEach(notif => {
              this._handleNotification(notif);
            });
          }
        }
      } catch (e) {
        // Ignore parse errors for non-JSON messages
      }
    });

    // Setup reconnection handling
    this.ws.on('close', (code, reason) => {
      const error = connectionClosedError(code, reason);
      this._rejectPending(error);
      this._debugLog('[Thread] WebSocket closed');
      this.isConnected = false;
      this._stopHeartbeat();
    });

    this.ws.on('error', (error) => {
      this._rejectPending(error);
      this._stopHeartbeat();
      this._debugLog('[Thread] WebSocket error:', error.message);
    });
  }

  /**
   * Reconnect and resubscribe to all active subscriptions
   * @returns {Promise<void>}
   */
  async reconnect() {
    if (this.isConnected) {
      this._debugLog('[Thread] Already connected');
      return;
    }

    return new Promise((resolve, reject) => {
      // Reconnect logic would need to be handled by creating a new WebSocket
      // For now, just resubscribe if connection is restored
      if (this.isConnected) {
        this._resubscribeAll();
        resolve();
      } else {
        reject(new Error('Not connected'));
      }
    });
  }

  /**
   * Start client-driven heartbeat to keep connection alive
   * Sends {action: "heartbeat"} every 30s so the server's
   * SetReadDeadline doesn't close idle connections.
   * @private
   */
  _startHeartbeat() {
    this._stopHeartbeat();
    this._heartbeatInterval = setInterval(() => {
      if (this.ws.readyState === 1) {
        this._send({ action: 'heartbeat' });
      }
    }, 30000);
  }

  /**
   * Stop the heartbeat interval
   * @private
   */
  _stopHeartbeat() {
    if (this._heartbeatInterval) {
      clearInterval(this._heartbeatInterval);
      this._heartbeatInterval = null;
    }
  }

  /**
   * Handle incoming notification (v2.0.0)
   * @private
   * @param {Object} notificationData - Notification data
   * @param {string} ackToken - Opaque ACK token for stateless ACK
   */
  _handleNotification(notificationData, ackToken = null) {
    const notifID = notificationData.notificationId;

    // Deduplicate notifications
    if (this.processedNotifications.has(notifID)) {
      this._debugLog('[Notification] Duplicate ignored');
      // Still send ACK (idempotent)
      this._sendAck(notifID, notificationData.threadId, ackToken);
      return;
    }

    // Add to processed set
    this.processedNotifications.add(notifID);

    // Prevent memory leak - remove oldest if too large
    if (this.processedNotifications.size > this.maxProcessedSize) {
      const firstItem = this.processedNotifications.values().next().value;
      this.processedNotifications.delete(firstItem);
    }

    const notification = new Notification(notificationData, this, ackToken);

    // Determine event pattern from notification
    // notification.source: 'execution' | 'validation' | 'thread'
    // notification.notificationType: 'execution.success', 'validation.violated', etc.
    const eventPattern = this._getEventPattern(notification);

    // Trigger handlers for this event pattern
    this._triggerHandlers(eventPattern, notification);

    // Route to thread-specific waitFor()
    const thread = this.threads.get(notification.threadId);
    if (thread) {
      thread._handleNotification(notification);
    }
  }

  /**
   * Get event pattern from notification for handler matching
   * @private
   * @param {Notification} notification - Notification object
   * @returns {string} - Event pattern like 'step.success' or 'rule.violated'
   */
  _getEventPattern(notification) {
    // Map notification source and type back to SDK event pattern
    // Engine now uses step/rule directly, no translation needed
    const source = notification.source || 'step';
    const type = notification.notificationType ? notification.notificationType.split('.')[1] : 'success';

    return `${source}.${type}`;
  }

  /**
   * Trigger handlers for a specific event pattern (v2.0.0)
   * @private
   * @param {string} eventPattern - Event pattern like 'step.success' or 'rule.violated'
   * @param {Notification} notification - Notification object
   */
  _triggerHandlers(eventPattern, notification) {
    const stepName = notification.stepName;
    const contractName = notification.contractName;

    // Build possible handler keys to check
    const keysToCheck = [];

    // 1. Exact match: "event:contract@stepName"
    if (contractName) {
      keysToCheck.push(`${eventPattern}:${contractName}@${stepName}`);
    }

    // 2. Wildcard contract: "event:stepName"
    keysToCheck.push(`${eventPattern}:${stepName}`);

    // 3. Wildcard type: "source.*:stepName" (e.g., "step.*:order_placed")
    const [source] = eventPattern.split('.');
    keysToCheck.push(`${source}.*:${stepName}`);

    // 4. Full wildcard: "*:stepName"
    keysToCheck.push(`*:${stepName}`);

    // Trigger all matching handlers
    keysToCheck.forEach(key => {
      const handlers = this.notificationHandlers.get(key);
      if (handlers && handlers.length > 0) {
        handlers.forEach(handler => {
          try {
            handler(notification);
          } catch (error) {
            console.error('[Notification] Handler error:', error);
          }
        });
      }
    });
  }

  /**
   * Send ACK for a notification
   * @private
   * @param {string} notificationId - Notification ID
   * @param {string} threadId - Thread ID
   * @param {string} ackToken - Opaque ACK token for stateless ACK (required)
   */
  _sendAck(notificationId, threadId, ackToken) {
    if (!ackToken) {
      console.error('[Connection] Cannot ACK: ackToken is required');
      return;
    }

    try {
      const ackMessage = {
        action: 'ack_notification',
        notification_id: notificationId,
        thread_id: threadId,
        ackToken: ackToken,
        processed: true
      };

      this.ws.send(JSON.stringify(ackMessage));
      this._debugLog('[Connection] ACK sent');
    } catch (error) {
      console.error('[Connection] Failed to send ACK:', error);
    }
  }

  /**
   * Join an existing thread using an invite token (standard across teams and
   * external parties) or by threadId (same-team services only).
   *
   * Cross-team joins using a plain `threadId` without an invite token reject
   * with an `Error` whose `code` is `'invite_required'`.
   *
   * @param {string} tokenOrThreadId - JWT invitation token (standard across teams) OR threadId (same-team direct join only)
   * @param {string|null} [role=null] - Role for same-team direct join (omitted for invite tokens; role and accessLevel come from the invite)
   * @returns {Promise<ThreadInstance>} - Returns a new ThreadInstance for the joined thread
   * @example
   * // Standard: join via invite token (works across teams; role and accessLevel come from the invite)
   * const thread = await connection.join(inviteToken);
   *
   * // Same-team only: direct join by threadId (defaults to participant accessLevel)
   * const thread = await connection.join(threadId);
   * const thread = await connection.join(threadId, 'supplier');
   */
  async join(tokenOrThreadId, role = null) {
    if (!tokenOrThreadId) {
      throw new Error("Token or threadId is required for join");
    }
    if (!this.isConnected) {
      throw new Error("Thread must be connected to join. Call Threadify.connect() first.");
    }
    if (typeof tokenOrThreadId !== 'string') {
      throw new Error('Invalid join parameters. Use join(token), join(threadId), or join(threadId, role)');
    }

    // Determine if this is token-based or direct join
    // Tokens (JWTs) have 3 dot-separated parts or are long opaque strings.
    const isTokenJoin = !role && (tokenOrThreadId.split('.').length === 3 || tokenOrThreadId.length > 50);
    const message = isTokenJoin
      ? { action: 'joinThread', threadToken: tokenOrThreadId }
      : { action: 'joinThread', threadId: tokenOrThreadId, ...(role ? { role } : {}) };

    if (isTokenJoin) {
      this._debugLog(`Joining thread with token: ${tokenOrThreadId.substring(0, 20)}...`);
    } else {
      this._debugLog(`Joining thread directly: ${tokenOrThreadId}${role ? ' as ' + role : ''}`);
    }

    let data;
    try {
      data = await request(this, message);
    } catch (error) {
      const resp = error.response;
      if (resp) {
        let errMessage = resp.message || 'Failed to join thread';
        if (resp.code === 'invite_required' && !/invite/i.test(errMessage)) {
          errMessage = resp.message
            ? `${resp.message} (joining another team's thread requires an invite token)`
            : "Joining another team's thread requires an invite token";
        }
        const err = new Error(errMessage);
        if (resp.code !== undefined) err.code = resp.code;
        err.response = resp;
        if (error.requestId !== undefined) err.requestId = error.requestId;
        throw err;
      }
      throw error;
    }

    this._debugLog(`Joined thread: ${data.threadId}`);
    this._debugLog(`Role: ${data.role}, AccessLevel: ${data.accessLevel}`);

    const existing = this.threads.get(data.threadId);
    if (existing) {
      if (data.contractId !== undefined) existing.contractId = data.contractId;
      if (data.contractName !== undefined) existing.contractName = data.contractName;
      if (data.contractVersion !== undefined) existing.contractVersion = data.contractVersion;
      if (data.label !== undefined) existing.label = data.label;
      if (data.threadKey !== undefined) existing.threadKey = data.threadKey;
      if (data.role !== undefined) existing.role = data.role;
      if (data.accessLevel !== undefined) existing.accessLevel = data.accessLevel;
      if (data.refs !== undefined) existing.refs = data.refs;
      return existing;
    }

    const threadInstance = new ThreadInstance(
      this,
      data.threadId,
      data.contractId,
      data.role,
      data.accessLevel,
      data.refs || null
    );
    if (data.contractName !== undefined) threadInstance.contractName = data.contractName;
    if (data.contractVersion !== undefined) threadInstance.contractVersion = data.contractVersion;
    if (data.label !== undefined) threadInstance.label = data.label;
    if (data.threadKey !== undefined) threadInstance.threadKey = data.threadKey;
    this.threads.set(data.threadId, threadInstance);
    return threadInstance;
  }
}

/**
 * ThreadInstance - Represents a specific thread with its own context
 */
export class ThreadInstance {
  constructor(connection, threadId, contractId, role, accessLevel, refs) {
    this.connection = connection;
    this.threadId = threadId;
    this.id = threadId; // Alias for backward compatibility
    this.contractId = contractId;
    this.role = role;
    this.accessLevel = accessLevel;
    this.refs = refs;
    this.tags = []; // Tags applied at thread creation (immutable)
    this.steps = new Map();
    this.invocationGrants = new Map();
    this.pendingWaits = new Map(); // stepName -> { resolve, reject, timeoutId, statuses }
  }

  /**
   * Create a new step in this thread
   * @param {string} stepName - Name of the step
   * @param {string} serviceName - Optional service name for the step
   * @returns {ThreadStep} - New ThreadStep instance
   */
  step(stepName, serviceName = null) {
    if (!stepName || typeof stepName !== 'string') {
      throw new Error('Step name must be a non-empty string');
    }

    const step = new ThreadStep(stepName, this, serviceName || this.connection.serviceName);
    this.steps.set(stepName, step);
    return step;
  }

  /** Record action evidence without completing a business step. */
  async captureAction(name, context = {}, options = {}) {
    if (typeof name !== 'string' || !name.trim() || name.length > 128) throw new TypeError('Action name must be 1–128 characters');
    if (!context || typeof context !== 'object' || Array.isArray(context) || Object.keys(context).length > 32) {
      throw new TypeError('Action context must be an object with at most 32 fields');
    }
    const bounded = {};
    for (const [key, value] of Object.entries(context)) {
      if (!key || key.length > 128 || !['string', 'number', 'boolean'].includes(typeof value)) {
        throw new TypeError('Action context fields must have names and primitive values');
      }
      bounded[key] = String(value);
      if (bounded[key].length > 512) throw new TypeError('Action context value exceeds 512 characters');
    }
    return request(this.connection, {
      action: 'recordBrowserAction', threadId: this.threadId, name: name.trim(),
      eventType: options.eventType || 'manual', path: options.path || '', context: bounded,
      eventId: options.eventId || globalThis.crypto?.randomUUID?.()
    });
  }

  /**
   * Get thread ID
   * @returns {string} - Thread ID
   */
  getThreadId() {
    return this.threadId;
  }

  /**
   * Get contract ID
   * @returns {string|null} - Contract ID or null for non-contract workflows
   */
  getContractId() {
    return this.contractId;
  }

  /**
   * Send a message through the WebSocket connection
   * @param {Object} message - Message to send
   */
  _send(message) {
    this.connection._send(message);
  }

  /**
   * Register a one-time response handler
   * Delegates to Connection's centralized FIFO dispatcher.
   * @param {Function} handler - Response handler function
   */
  _onceResponse(handler, reject) {
    this.connection._onceResponse(handler, reject);
  }

  /** Explain current Contract eligibility; this does not claim execution. */
  async can(options) {
    const candidate = decisionCandidate(options);
    if (options.context !== undefined && (options.context === null || typeof options.context !== 'object' || Array.isArray(options.context))) {
      throw new TypeError('Context must be a JSON object');
    }
    const data = await this.connection._getDataRetriever().graphqlClient.query(CAN_QUERY, {
      threadId: this.threadId, ...candidate, context: options.context ?? null
    });
    return data.can;
  }

  /** Advisory classifier response for one candidate; this does not claim execution. */
  async should(options) {
    const candidate = decisionCandidate(options);
    const data = await this.connection._getDataRetriever().graphqlClient.query(SHOULD_QUERY, {
      threadId: this.threadId, ...candidate
    });
    return data.should;
  }

  /** List bounded, Contract-valid paths from the current Thread state. */
  async next() {
    const data = await this.connection._getDataRetriever().graphqlClient.query(NEXT_QUERY, { threadId: this.threadId });
    return data.next;
  }

  /**
   * Create an invitation token for this thread
   * @param {Object} options - Invitation options
   * @param {string} options.role - Required business/contract role (e.g., "supplier", "merchant")
   * @param {string} [options.accessLevel=Threadify.FOR_EXTERNAL] - Optional access level. Use Threadify.FOR_EXTERNAL (default), Threadify.FOR_OBSERVER, or Threadify.FOR_PARTICIPANT.
   * @param {string} [options.expiresIn="24h"] - Optional expiry duration
   * @returns {Promise<Object>} - Invitation response with token and metadata
   * @example
   * // Invite external supplier with read-only access
   * const invite = await thread.inviteParty({
   *   role: 'supplier',
   *   accessLevel: Threadify.FOR_OBSERVER
   * });
   *
   * // Invite as external (default)
   * const invite = await thread.inviteParty({ role: 'supplier' });
   */
  async inviteParty(options = {}) {
    const {
      role,
      accessLevel = "external",
      expiresIn = "24h"
    } = options;

    if (!role) {
      throw new Error("Role is required for inviteParty");
    }

    return new Promise((resolve, reject) => {
      this._onceResponse((message) => {
        if (message.action === 'inviteParty' || message.threadToken) {
          if (message.status === 'success') {
            resolve({
              token: message.threadToken,
              threadId: this.threadId,
              role: message.role,
              accessLevel: message.accessLevel,
              expiresAt: message.expiresAt
            });
          } else {
            reject(new Error(message.message || 'Failed to create invitation token'));
          }
          return true;
        }
        return false;
      }, reject);

      this._send({
        action: 'inviteParty',
        threadId: this.id,
        role,
        accessLevel,
        expiresIn
      });
    });
  }

  /** Wait for flow permission for one invocation. Does not mark the step successful. */
  async waitFor(stepName, options = {}) {
    if (typeof stepName !== 'string' || !stepName.trim()) throw new TypeError('Step name is required');
    const id = options.invocationId ?? invocationID();
    const query = { stepName, invocationId: id };
    let result;
    try { result = await waitForDecision(this, query, options); }
    catch (error) { error.invocationId = id; error.stepName = stepName; throw error; }
    if (result.decision !== 'allowed') throw waitError('THREADIFY_PERMISSION_DENIED', result.message || 'Permission denied', { decision: result });
    const grant = {
      ...result,
      cancel: async () => {
        const cancelled = await request(this.connection, { action: 'waitFor', threadId: this.threadId, ...query, cancel: true });
        if (cancelled.decision !== 'cancelled') throw waitError('THREADIFY_PERMISSION_DENIED', cancelled.message, { decision: cancelled });
        if (this.invocationGrants.get(stepName)?.invocationId === id) this.invocationGrants.delete(stepName);
        return cancelled;
      }
    };
    this.invocationGrants.set(stepName, grant);
    return grant;
  }

  /** Resume waiting for the exact event returned by a prior submission. */
  async waitForValidation(stepName, stepId, options = {}) {
    const result = await waitForDecision(this, { stepName, stepId }, options);
    if (result.decision !== 'passed') {
      throw waitError(result.decision === 'violated' ? 'THREADIFY_VALIDATION_VIOLATED' : 'THREADIFY_VALIDATION_UNAVAILABLE', result.message || 'Validation unavailable', { validation: result, stepId });
    }
    return result;
  }

  /**
   * Add external references to this thread
   * @param {Object} refs - Key-value pairs of external references
   * @returns {Promise<Object>} - Response from server
   */
  async addRefs(refs) {
    if (!refs || typeof refs !== 'object' || Object.keys(refs).length === 0) {
      throw new Error('Refs must be a non-empty object');
    }

    return new Promise((resolve, reject) => {
      this._onceResponse((message) => {
        if (message.action === 'addRefs') {
          if (message.status === 'success') {
            // Update local refs
            this.refs = { ...this.refs, ...refs };
            resolve(message);
          } else {
            reject(new Error(message.message || 'Failed to add refs'));
          }
          return true;
        }
        return false;
      }, reject);

      this._send({
        action: 'addRefs',
        threadId: this.threadId,
        refs
      });
    });
  }

  /**
   * Link this thread to another thread
   * @param {string} threadId - Thread ID to link to
   * @param {string} relationship - Type of relationship (default: 'parent')
   * @returns {Promise<Object>} - Response from server
   */
  async linkThread(threadId, relationship = 'parent') {
    if (!threadId || typeof threadId !== 'string') {
      throw new Error('Thread ID must be a non-empty string');
    }

    // Validate UUID format
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(threadId)) {
      throw new Error('Invalid thread ID format');
    }

    // Use addRefs under the hood with special prefix
    const refKey = `linkedThread:${relationship}`;
    return this.addRefs({ [refKey]: threadId });
  }


  /**
   * Close the thread and mark it as cancelled on the server
   * Marks the thread as cancelled
   * @param {string|Object} reason - Optional reason for closure (string) or data object
   * @returns {Promise<Object>} - Server response
   */
  async cancel(reason = '') {
    return this._endThread('cancelled', reason);
  }

  /**
   * Mark the thread as completed on the server
   * For contract-linked threads, this will be rejected unless terminal state is reached
   * @param {string|Object} reason - Optional reason for completion (string) or data object
   * @returns {Promise<Object>} - Server response
   */
  async complete(reason = '') {
    return this._endThread('completed', reason);
  }

  /**
   * Internal method to end a thread (cancel or complete)
   * @private
   */
  async _endThread(status, reason = '') {
    return new Promise((resolve, reject) => {
      this._onceResponse((message) => {
        // Support both old (closeThread) and new (threadEnd) action names
        if (message.action === 'closeThread' || message.action === 'threadEnd') {
          if (message.status === 'success') {
            // Cleanup local state after successful end
            this._cleanup();

            resolve({
              threadId: this.threadId,
              status: message.threadStatus,
              endedAt: message.closedAt || message.completedAt || message.cancelledAt,
              message: message.message
            });
          } else {
            reject(new Error(message.message || 'Failed to end thread'));
          }
          return true;
        }
        return false;
      }, reject);

      // Prepare end data
      const endData = { status };
      if (typeof reason === 'string' && reason) {
        endData.reason = reason;
      } else if (typeof reason === 'object' && reason !== null) {
        Object.assign(endData, reason);
      }

      // Use new action name (server supports both for backward compatibility)
      this._send({
        action: 'threadEnd',
        threadId: this.threadId,
        ...endData
      });
    });
  }

  /**
   * Cleanup local thread state (internal use)
   * @private
   */
  _cleanup() {
    // Reject any pending waitFor() promises
    this.pendingWaits.forEach((pending, stepName) => {
      clearTimeout(pending.timeoutId);
      pending.reject(new Error(`Thread closed while waiting for step: ${stepName}`));
    });
    this.pendingWaits.clear();

    // Remove from connection's thread registry
    this.connection.threads.delete(this.threadId);
  }
}

/** Preserve explicit policy close reasons without guessing why an ordinary disconnect occurred. */
export function connectionClosedError(closeCode, rawReason) {
  const reason = rawReason?.toString() || '';
  const error = new Error('Threadify connection closed before the operation was acknowledged; its outcome may be unknown');
  error.code = 'THREADIFY_CONNECTION_CLOSED';
  error.status = 502;
  error.closeCode = closeCode;
  if (closeCode === 1008 && reason === 'registry_allowance_exceeded') {
    error.message = 'Threadify Registry allowance exceeded';
    error.code = 'THREADIFY_ALLOWANCE_EXCEEDED';
    error.status = 429;
  } else if (closeCode === 1008 && reason === 'license_unavailable') {
    error.message = 'Threadify license is unavailable';
    error.code = 'THREADIFY_LICENSE_UNAVAILABLE';
    error.status = 503;
  } else if (closeCode === 1013 && reason === 'accounting_unavailable') {
    error.message = 'Threadify accounting is unavailable';
    error.code = 'THREADIFY_ACCOUNTING_UNAVAILABLE';
    error.status = 503;
  }
  return error;
}
