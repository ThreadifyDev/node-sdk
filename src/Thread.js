import { request, awaitDecision, waitError, invocationID, checkedOutcome } from './Wait.js';
import { runStep, threadFields } from './ThreadStep.js';
import { Notification } from './Notification.js';
import { DataRetriever, ArchivedThread, ArchivedStep } from './DataRetriever.js';
import { AppJobRunner } from './Jobs.js';

/**
 * Rulebooks name thread events with a "$" ("$thread.completed"). Accept that
 * spelling too, so the same name works in rules and in subscribe().
 * @param {string} event
 * @returns {string}
 */
function normalizeEvent(event) {
  return typeof event === 'string' && event.startsWith('$thread.') ? event.slice(1) : event;
}

function normalizeThreadKey(key) {
  if (typeof key !== 'string' || !key.trim()) {
    throw new TypeError('threadKey must be a non-empty string');
  }
  const trimmed = key.trim();
  if (new TextEncoder().encode(trimmed).length > 1024) {
    throw new TypeError('threadKey exceeds 1024 bytes');
  }
  return trimmed;
}

/**
 * Connection - Represents a gRPC connection to Threadify Engine
 */
export class Connection {
  constructor(rpc, apiKey, serviceName = null, graphqlUrl = null, debug = false, maxInFlight = 10) {
    this.rpc = rpc;
    this.apiKey = apiKey;
    this.serviceName = serviceName;
    this.graphqlUrl = graphqlUrl;
    this.debug = debug;
    this.maxInFlight = maxInFlight; // Maximum unACKed notifications
    this.isConnected = false;
    this.activeThreads = new Map(); // Map of threadId -> thread info
    this.threads = new Map(); // Map of threadId -> ThreadInstance (for notification routing)
    this._grantsByKey = new Map(); // Only threads with outstanding can() grants
    this._runningSteps = 0;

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
    this._jobRunner = new AppJobRunner(this);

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
   * Fetch evaluated sectioned profile data for an entity (full profile or selected sections).
   * @param {string} slug - Profile slug (e.g. 'customers')
   * @param {string} refValue - Entity reference value (e.g. 'cust_123')
   * @param {Object} [options] - { sections?: string[], range?: '7d'|'30d'|'90d'|'all', version?: number }
   */
  async getProfile(slug, refValue, options = {}) {
    return this._getDataRetriever().getProfile(slug, refValue, options);
  }

  /**
   * Fetch a single named section of an entity's profile data.
   * @param {string} slug - Profile slug
   * @param {string} refValue - Entity reference value
   * @param {string} section - Section key (e.g. 'billing')
   * @param {Object} [options] - { range?: '7d'|'30d'|'90d'|'all', version?: number }
   */
  async getProfileSection(slug, refValue, section, options = {}) {
    return this._getDataRetriever().getProfileSection(slug, refValue, section, options);
  }

  /**
   * List or incrementally export entity profiles with sectioned data (for ETLs & batch sync).
   * @param {string} slug - Profile slug
   * @param {Object} [options] - { sections?, range?, version?, updatedSince?, limit?, offset?, includeData? }
   */
  async listProfileEntities(slug, options = {}) {
    return this._getDataRetriever().listProfileEntities(slug, options);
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
   * Options describe creation defaults. Resuming preserves the stored rulebook
   * version, label and refs; an explicitly conflicting rulebook is rejected.
   */
  async thread(threadKey, options = {}) {
    threadKey = normalizeThreadKey(threadKey);
    const fields = threadFields(options, true);
    if (!this.isConnected) throw new Error('Not connected. Call Threadify.connect() first.');
    const response = await request(this, {
      action: 'thread', threadKey,
      ...fields, serviceName: options.serviceName || this.serviceName,
    });
    if (!response.threadId || response.threadKey !== threadKey) {
      throw new Error('Engine returned an invalid thread identity');
    }
    const thread = this.threads.get(response.threadId) ||
      new ThreadInstance(this, response.threadId, response.rulebookId || null, null, null, response.refs || {});
    Object.assign(thread, {
      threadKey: response.threadKey, label: response.label || '',
      rulebookId: response.rulebookId || null, rulebookName: response.rulebookName || null,
      rulebookVersion: response.rulebookVersion ?? null,
      refs: response.refs || {}, tags: response.tags || [],
    });
    this.threads.set(response.threadId, thread);
    // Only a key resolved in this team's namespace can route a keyed step.
    // A thread joined by invitation may have the same key in another team.
    thread._localKey = threadKey;
    if (thread.invocationGrants.size) this._grantsByKey.set(threadKey, thread);
    return thread;
  }

  /**
   * Run locally, then report one completed event addressed by key or existing ID.
   * No thread lookup, join or retry is performed.
   */
  async step(target, stepName, fn) {
    if (arguments.length !== 3) throw new TypeError('Expected step(target, name, callback)');
    if (typeof target === 'string') {
      const key = normalizeThreadKey(target);
      return runStep({ connection: this, threadKey: key }, stepName, fn);
    }
    if (!target || typeof target !== 'object' || Array.isArray(target) ||
        Object.keys(target).length !== 1 || !Object.prototype.hasOwnProperty.call(target, 'threadId') ||
        typeof target.threadId !== 'string' || !target.threadId.trim()) {
      throw new TypeError('Expected a thread key or { threadId } with a non-empty string ID');
    }
    const threadId = target.threadId.trim();
    const thread = this.threads.get(threadId) || { connection: this, threadId };
    return runStep(thread, stepName, fn);
  }

  /**
   * Start a new thread (returns a ThreadInstance)
   * @deprecated Use connection.thread(threadKey, options) to create or resume.
   * @param {...any} args - Variable arguments:
   *   - start() - Free-form workflow
   *   - start(label) - Free-form with label
   *   - start(label, { serviceName, refs }) - Free-form with options
   *   - start(label, rulebookName) - Rulebook workflow
   *   - start(label, rulebookName, { serviceName, refs }) - Rulebook with options
   *   - start(label, null, { serviceName, refs }) - Free-form with options (explicit)
   * @returns {Promise<ThreadInstance>} - Returns a ThreadInstance for fluent API
   */
  async start(...args) {
    if (!this.isConnected) {
      throw new Error('Not connected. Call Threadify.connect() first.');
    }

    let rulebookName = null;
    let serviceName = null;
    let options = {};

    if (args.length === 0) {
      // start() -> free-form
    } else if (args.length === 1) {
      // start(label) -> free-form with label
      options = { label: args[0] };
    } else if (args.length === 2) {
      if (typeof args[1] === 'object' && args[1] !== null) {
        // start(label, { serviceName, refs }) -> free-form with options
        options = { label: args[0], ...args[1] };
        serviceName = args[1].serviceName || null;
      } else if (typeof args[1] === 'string') {
        // start(label, rulebookName) -> rulebook
        options = { label: args[0] };
        rulebookName = args[1];
      } else {
        throw new Error('Second argument must be a rulebook name (string) or options (object)');
      }
    } else if (args.length === 3) {
      // start(label, rulebookName|null, { serviceName, refs })
      options = { label: args[0], ...args[2] };
      rulebookName = args[1] || null;
      serviceName = args[2] ? args[2].serviceName : null;
    } else {
      throw new Error('Invalid arguments. Use start(), start(label), start(label, options), start(label, rulebookName), or start(label, rulebookName, options)');
    }

    // Validate parameters
    if (rulebookName && typeof rulebookName !== 'string') {
      throw new Error('Rulebook name must be a string');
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

    const message = {
      action: 'startThread',
      ...(rulebookName ? { rulebookName } : {}),
      refs: {}
    };
    const effectiveServiceName = serviceName || this.serviceName;
    if (effectiveServiceName) message.refs.serviceName = effectiveServiceName;
    if (options.label) message.refs.label = options.label;
    if (options.refs && typeof options.refs === 'object') Object.assign(message.refs, options.refs);
    if (Array.isArray(options.tags) && options.tags.length > 0) message.tags = options.tags;
    if (rulebookName) message.role = effectiveServiceName ? effectiveServiceName.replace(/-service$/, '') : 'participant';

    const data = await request(this, message);
    const threadInstance = new ThreadInstance(this, data.threadId, rulebookName, null, null, {});
    threadInstance.threadKey = data.threadKey;
    threadInstance.rulebookName = data.rulebookName || rulebookName;
    threadInstance.rulebookVersion = data.rulebookVersion ?? null;
    threadInstance.label = data.label || options.label || '';
    threadInstance.refs = data.refs || {};
    threadInstance.tags = Array.isArray(options.tags) ? [...options.tags] : [];
    this.threads.set(data.threadId, threadInstance);
    return threadInstance;
  }

  /**
   * Close the thread connection
   */
  async close(options = {}) {
    if (this.rpc.readyState === 3) return;
    const timeout = options?.timeout ?? 5000;
    if (!Number.isFinite(timeout) || timeout < 0) {
      throw new TypeError('close timeout must be a non-negative number of milliseconds');
    }
    // Drain any in-flight app job runs gracefully before closing.
    if (this._jobRunner) {
      await this._jobRunner.drain(timeout);
    }
    // Let running callbacks submit their report and allow requests already
    // sent to receive replies before closing, bounded by the timeout.
    await this._drainPending(timeout);
    if (this.rpc.readyState !== 1) {
      this.isConnected = false;
      if (this.rpc.readyState !== 3) this.rpc.close();
      return;
    }
    return new Promise((resolve) => {
      const message = { action: 'closeConnection' };
      let timer;
      const finish = () => {
        clearTimeout(timer);
        this.isConnected = false;
        if (this.rpc.readyState !== 3) this.rpc.close();
        resolve();
      };

      const responseHandler = (data) => {
        if (data.action === 'closeConnection') {
          finish(); // Close gRPC transport immediately after receiving response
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
   * Resolve once callbacks and pending requests finish, or at the deadline.
   * Polling runs on timers, so promise continuations that send follow-up
   * messages (for example a step after its thread() reply) are seen too.
   * @private
   */
  _drainPending(timeout) {
    const deadline = Date.now() + timeout;
    return new Promise((resolve) => {
      const check = () => {
        const idle = !this._runningSteps && this._pendingResponseHandlers.length === 0;
        if (idle || this.rpc.readyState !== 1 || Date.now() >= deadline) {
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
   * Send subscription to server (internal)
   * @private
   */
  _sendSubscription(stepName, eventTypes, replace = false) {
    if (!this.isConnected) {
      console.warn('[Thread] Cannot subscribe - not connected');
      return;
    }

    const existing = this._activeSubscriptions.get(stepName) || [];
    const merged = [...new Set([...(replace ? [] : existing), ...eventTypes])];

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
  _send(message, transportOptions) {
    try {
      if (this.rpc.readyState !== 1) throw connectionClosedError();
      this.rpc.send(JSON.stringify(message), transportOptions);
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
   * Get rulebook ID
   * @returns {string|null} - Current rulebook ID
   */
  getRulebookId() {
    return this.rulebookId;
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

    // Store handler
    const handlerKey = `${event}:${stepName}`;
    if (!this.notificationHandlers.has(handlerKey)) {
      this.notificationHandlers.set(handlerKey, []);
    }
    this.notificationHandlers.get(handlerKey).push(actualHandler);

    this._syncSubscription(stepName);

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
  unsubscribe(event, stepName = 'global') {
    event = normalizeEvent(event);
    stepName ||= 'global';
    const handlerKey = `${event}:${stepName}`;
    this.notificationHandlers.delete(handlerKey);

    // Check if any handlers remain for this step
    const hasHandlers = Array.from(this.notificationHandlers.keys())
      .some(key => key.endsWith(`:${stepName}`));

    if (!hasHandlers) {
      this._sendUnsubscription(stepName);
    } else {
      this._syncSubscription(stepName);
    }

    return this;
  }

  // Subscribe replaces the Engine filter for a step. Send the union of all
  // remaining handlers so adding a rule listener cannot disable step events.
  _syncSubscription(stepName) {
    const types = new Set();
    for (const key of this.notificationHandlers.keys()) {
      const separator = key.indexOf(':');
      if (key.slice(separator + 1) !== stepName) continue;
      for (const type of this._buildEventTypes(...this._parseEvent(key.slice(0, separator)))) types.add(type);
    }
    this._sendSubscription(stepName, [...types], true);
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
   * Setup notification listener for incoming gRPC messages
   * Centralized dispatcher: routes responses FIFO to pending handlers,
   * then falls through to notification handling.
   * @private
   */
  _setupNotificationListener() {
    this.rpc.on('message', (data) => {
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
          if (message.action === 'job_run') {
            this._jobRunner?.handleJobRun(message);
            return;
          }
          // Handle single notification (push-based with ackToken)
          if (message.action === 'notification') {
            this._handleNotification(message.notification, message.ackToken);
          }

          // Handle notification batch
          if (message.action === 'notification_batch') {
            message.notifications.forEach(notif => {
              this._handleNotification(notif, notif.ackToken || null);
            });
          }
        }
      } catch (e) {
        // Ignore parse errors for non-JSON messages
      }
    });

    // Setup reconnection handling
    this.rpc.on('close', (code, reason) => {
      const error = connectionClosedError(code, reason);
      this._rejectPending(error);
      this._debugLog('[Thread] gRPC connection closed');
      this.isConnected = false;
      this._stopHeartbeat();
    });

    this.rpc.on('error', (error) => {
      this._rejectPending(connectionClosedError(error?.code, error?.message));
      this._stopHeartbeat();
      this._debugLog('[Thread] gRPC connection error:', error.message);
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
      // Reconnect logic would need to be handled by creating a new gRPC connection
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
      if (this.rpc.readyState === 1) {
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
    const rulebookName = notification.rulebookName;

    // Build possible handler keys to check
    const keysToCheck = [];

    // 1. Exact match: "event:rulebook@stepName"
    if (rulebookName) {
      keysToCheck.push(`${eventPattern}:${rulebookName}@${stepName}`);
    }

    // 2. Wildcard rulebook: "event:stepName"
    keysToCheck.push(`${eventPattern}:${stepName}`);

    // 3. Wildcard type: "source.*:stepName" (e.g., "step.*:order_placed")
    const [source] = eventPattern.split('.');
    keysToCheck.push(`${source}.*:${stepName}`);

    // 4. Full wildcard: "*:stepName"
    keysToCheck.push(`*:${stepName}`);

    keysToCheck.push(`${eventPattern}:global`, `${source}.*:global`, '*:global');

    // Global thread events may already have stepName=global. Deliver once per
    // registered handler key even when multiple matching paths reach it.
    new Set(keysToCheck).forEach(key => {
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
        ack_token: ackToken,
        processed: true
      };

      this.rpc.send(JSON.stringify(ackMessage));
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
      if (data.rulebookId !== undefined) existing.rulebookId = data.rulebookId;
      if (data.rulebookName !== undefined) existing.rulebookName = data.rulebookName;
      if (data.rulebookVersion !== undefined) existing.rulebookVersion = data.rulebookVersion;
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
      data.rulebookId,
      data.role,
      data.accessLevel,
      data.refs || null
    );
    if (data.rulebookName !== undefined) threadInstance.rulebookName = data.rulebookName;
    if (data.rulebookVersion !== undefined) threadInstance.rulebookVersion = data.rulebookVersion;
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
  constructor(connection, threadId, rulebookId, role, accessLevel, refs) {
    this.connection = connection;
    this.threadId = threadId;
    this.id = threadId; // Alias for backward compatibility
    this.rulebookId = rulebookId;
    this.role = role;
    this.accessLevel = accessLevel;
    this.refs = refs;
    this.tags = []; // Tags applied at thread creation (immutable)
    this.invocationGrants = new Map();
    this.pendingWaits = new Map(); // stepName -> { resolve, reject, timeoutId, statuses }
  }

  /** Run a callback and send its final outcome once it settles. */
  async step(stepName, fn) {
    if (arguments.length !== 2) throw new TypeError('Expected step(name, callback)');
    return runStep(this, stepName, fn);
  }

  /**
   * Get thread ID
   * @returns {string} - Thread ID
   */
  getThreadId() {
    return this.threadId;
  }

  /**
   * Get rulebook ID
   * @returns {string|null} - Rulebook ID or null for free-form workflows
   */
  getRulebookId() {
    return this.rulebookId;
  }

  /**
   * Send a message through the gRPC connection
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

  /**
   * Create an invitation token for this thread
   * @param {Object} options - Invitation options
   * @param {string} options.role - Required label for the invited party (e.g., "supplier", "merchant")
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

    const message = await request(this.connection, {
      action: 'inviteParty', threadId: this.threadId, role, accessLevel, expiresIn
    });
    return {
      token: message.threadToken,
      threadId: this.threadId,
      role: message.role,
      accessLevel: message.accessLevel,
      expiresAt: message.expiresAt
    };
  }

  /**
   * Ask whether this step may run next. The Engine runs the rulebook's `before`
   * rules with `options.context`. When they allow it, the step is reserved for
   * this invocation until you report it or call `grant.cancel()`, so two callers
   * can't act on the same "yes". Throws THREADIFY_PERMISSION_DENIED otherwise.
   * Run the reserved step with thread.step(name, fn) or connection.step(target, name, fn).
   */
  async can(stepName, options = {}) {
    if (typeof stepName !== 'string' || !stepName.trim()) throw new TypeError('Step name is required');
    stepName = stepName.trim();
    if (options.context !== undefined && (options.context === null || typeof options.context !== 'object' || Array.isArray(options.context))) {
      throw new TypeError('Context must be a JSON object');
    }
    const id = options.invocationId ?? invocationID();
    const query = { stepName, invocationId: id };
    let result;
    try { result = await awaitDecision(this, 'can', { ...query, ...(options.context ? { context: options.context } : {}) }, options); }
    catch (error) { error.invocationId = id; error.stepName = stepName; throw error; }
    if (result.decision !== 'allowed') throw waitError('THREADIFY_PERMISSION_DENIED', result.message || 'Permission denied', { decision: result });
    const grant = {
      ...result,
      cancel: async () => {
        const cancelled = await request(this.connection, { action: 'can', threadId: this.threadId, ...query, cancel: true });
        if (cancelled.decision !== 'cancelled') throw waitError('THREADIFY_PERMISSION_DENIED', cancelled.message, { decision: cancelled });
        if (this.invocationGrants.get(stepName)?.invocationId === id) this._takeGrant(stepName);
        return cancelled;
      }
    };
    this.invocationGrants.set(stepName, grant);
    if (this._localKey) this.connection._grantsByKey.set(this._localKey, this);
    return grant;
  }

  _takeGrant(stepName) {
    const grant = this.invocationGrants.get(stepName);
    if (!grant) return;
    this.invocationGrants.delete(stepName);
    if (!this.invocationGrants.size && this.connection._grantsByKey.get(this._localKey) === this) {
      this.connection._grantsByKey.delete(this._localKey);
    }
    return grant;
  }

  /**
   * Wait until a step has happened and been judged correct: it succeeded and
   * every rule on it passed. Without `options.stepId` this waits on the latest
   * report of `stepName` on the thread, from any service; with it, on that exact
   * event (for example `error.stepId` after a report wait timed out).
   * Throws THREADIFY_VALIDATION_VIOLATED, THREADIFY_STEP_FAILED or
   * THREADIFY_VALIDATION_UNAVAILABLE when the step isn't correct.
   */
  async waitFor(stepName, options = {}) {
    if (typeof stepName !== 'string' || !stepName.trim()) throw new TypeError('Step name is required');
    if (options.stepId !== undefined && (typeof options.stepId !== 'string' || !options.stepId)) throw new TypeError('stepId must be a non-empty string');
    try { return checkedOutcome(await awaitDecision(this, 'waitFor', { stepName, ...(options.stepId ? { stepId: options.stepId } : {}) }, options)); }
    catch (error) { error.stepName = stepName; throw error; }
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

    const message = await request(this.connection, { action: 'addRefs', threadId: this.threadId, refs });
    this.refs = { ...this.refs, ...refs };
    return message;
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
    const endData = { status };
    if (typeof reason === 'string' && reason) endData.reason = reason;
    else if (typeof reason === 'object' && reason !== null) {
      // The Engine accepts status and reason; ignore extra object properties.
      if (reason.status !== undefined) endData.status = reason.status;
      if (reason.reason !== undefined) endData.reason = reason.reason;
    }
    const message = await request(this.connection, { action: 'threadEnd', threadId: this.threadId, ...endData });
    this._cleanup();
    return {
      threadId: this.threadId,
      status: message.threadStatus,
      endedAt: message.closedAt || message.completedAt || message.cancelledAt,
      message: message.message
    };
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
    this.invocationGrants.clear();
    if (this.connection._grantsByKey.get(this._localKey) === this) {
      this.connection._grantsByKey.delete(this._localKey);
    }

    // Remove from connection's thread registry
    this.connection.threads.delete(this.threadId);
  }
}

/** Preserve explicit gRPC policy reasons without guessing why an ordinary disconnect occurred. */
export function connectionClosedError(code, rawReason) {
  const grpcCode = typeof code === 'string' ? code.toUpperCase() : '';
  const reason = (rawReason ?? (typeof code === 'string' && !/^[A-Z0-9_]+$/.test(code) ? code : ''))?.toString() || '';
  const normalized = reason.toLowerCase();
  const error = new Error('Threadify connection closed before the operation was acknowledged; its outcome may be unknown');
  error.code = 'THREADIFY_CONNECTION_CLOSED';
  error.status = 502;
  if (normalized === 'registry_allowance_exceeded' || (grpcCode === 'RESOURCE_EXHAUSTED' && normalized.includes('registry allowance exceeded'))) {
    error.message = 'Threadify Registry allowance exceeded';
    error.code = 'THREADIFY_ALLOWANCE_EXCEEDED';
    error.status = 429;
  } else if (normalized === 'license_unavailable' || (grpcCode === 'PERMISSION_DENIED' && normalized.includes('license unavailable'))) {
    error.message = 'Threadify license is unavailable';
    error.code = 'THREADIFY_LICENSE_UNAVAILABLE';
    error.status = 503;
  } else if (normalized === 'accounting_unavailable' || (grpcCode === 'UNAVAILABLE' && normalized.includes('accounting unavailable'))) {
    error.message = 'Threadify accounting is unavailable';
    error.code = 'THREADIFY_ACCOUNTING_UNAVAILABLE';
    error.status = 503;
  }
  return error;
}
