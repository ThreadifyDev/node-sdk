/**
 * DataRetriever - GraphQL-based data retrieval for archived threads
 * Provides read-only access to historical thread data
 */

// Ref maps deliberately contain one pair: the engine's lookup is singular.
function referencePair(refs) {
  if (!refs || typeof refs !== 'object' || Array.isArray(refs) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(refs))) {
    throw new TypeError('Reference must be an object containing exactly one ref pair');
  }
  const entries = Object.entries(refs);
  if (entries.length !== 1) {
    throw new TypeError('Reference must contain exactly one ref pair');
  }
  const [refKey, refValue] = entries[0];
  if (!refKey.trim() || typeof refValue !== 'string' || !refValue.trim()) {
    throw new TypeError('Reference key and value must be non-empty strings');
  }
  return { refKey, refValue };
}

// GraphQL Fragments for reusability
const THREAD_FIELDS = `
  id
  rulebookId
  rulebookName
  rulebookVersion
  ownerId
  companyId
  status
  lastHash
  startedAt
  completedAt
  error
  refs
`;

const STEP_FIELDS = `
  threadId
  stepName
  idempotencyKey
  status
  retryCount
  firstSeenAt
  lastUpdatedAt
  latestStepID
  previousStep
  verified
  verificationError
`;

const STEP_HISTORY_FIELDS = `
  attempt
  timestamp
  status
  context
  duration
  error
`;

const SUB_STEP_FIELDS = `
  id
  threadId
  stepId
  name
  status
  payload
  recordedAt
`;

const VALIDATION_RESULT_FIELDS = `
  validationId
  threadId
  stepId
  stepName
  idempotencyKey
  timestamp
  validations {
    type
    message
    field
    expected
    actual
    rule
  }
  overallStatus
  hasCriticalViolation
  criticalCount
  warningCount
  minorCount
  infoCount
  totalValidations
`;

/**
 * ArchivedThread - Represents a historical thread with read-only access
 */
export class ArchivedThread {
  constructor(threadData, graphqlClient) {
    this.id = threadData.id;
    this.rulebookId = threadData.rulebookId;
    this.rulebookName = threadData.rulebookName;
    this.rulebookVersion = threadData.rulebookVersion;
    this.ownerId = threadData.ownerId;
    this.companyId = threadData.companyId;
    this.status = threadData.status;
    this.startedAt = threadData.startedAt;
    this.completedAt = threadData.completedAt;
    this.error = threadData.error;
    this.refs = threadData.refs ? JSON.parse(threadData.refs) : null;
    this.graphqlClient = graphqlClient;
  }

  /**
   * Get thread ID (alias for id property for API consistency)
   */
  get threadId() {
    return this.id;
  }

  /**
   * Get creation timestamp (alias for startedAt)
   */
  get createdAt() {
    return this.startedAt;
  }

  /**
   * Get all steps for this thread
   * @param {string} stepIdentifier - Optional filter: "stepName" or "stepName:idempotencyKey"
   * @param {Object} options - Optional query options
   * @param {string} options.status - Filter by status (success, failed, error)
   * @returns {Promise<Array<ArchivedStep>>}
   */
  async steps(stepIdentifier = null, options = {}) {
    let stepName = null;
    let idempotencyKey = null;

    // Parse stepIdentifier if provided
    if (stepIdentifier) {
      [stepName, idempotencyKey] = stepIdentifier.split(':');
    }

    const status = options.status || null;

    const query = `
      query GetThreadSteps($threadId: ID!, $stepName: String, $idempotencyKey: String, $status: String) {
        thread(id: $threadId) {
          steps(stepName: $stepName, idempotencyKey: $idempotencyKey, status: $status) {
            ${STEP_FIELDS}
            history(limit: 1) {
              ${STEP_HISTORY_FIELDS}
            }
          }
        }
      }
    `;

    const variables = {
      threadId: this.id,
      stepName,
      idempotencyKey,
      status
    };

    const data = await this.graphqlClient.query(query, variables);
    
    if (!data.thread || !data.thread.steps) {
      return [];
    }

    return data.thread.steps.map(stepData => 
      new ArchivedStep(stepData, this.graphqlClient)
    );
  }


  /**
   * Get validation results for this thread
   * @param {Object} options - Query options
   * @returns {Promise<Array<ValidationResult>>}
   */
  async validationResults(options = {}) {
    const query = `
      query GetThreadValidations($threadId: ID!, $options: ValidationQueryOptions) {
        thread(id: $threadId) {
          validationResults(options: $options) {
            ${VALIDATION_RESULT_FIELDS}
          }
        }
      }
    `;

    const variables = {
      threadId: this.id,
      options: options || null
    };

    const data = await this.graphqlClient.query(query, variables);
    
    if (!data.thread || !data.thread.validationResults) {
      return [];
    }

    return data.thread.validationResults;
  }

  /**
   * Get complete thread picture with all nested data in a single GraphQL query
   * This is more efficient than making multiple separate queries
   * @param {Object} options - Query options
   * @param {number} options.stepHistoryLimit - Limit for step history records per step (default: 50)
   * @param {number} options.validationLimit - Limit for validation results (default: 10)
   * @param {string} options.stepName - Filter steps by name (optional)
   * @param {string} options.idempotencyKey - Filter steps by idempotency key (optional)
   * @param {string} options.status - Filter steps by status (optional)
   * @returns {Promise<Object>} Complete thread data with steps, history, and validations
   */
  async getCompleteData(options = {}) {
    const query = `
      query GetCompleteThread(
        $id: ID!
        $stepName: String
        $idempotencyKey: String
        $status: String
        $stepHistoryLimit: Int
        $validationLimit: Int
      ) {
        thread(id: $id) {
          ${THREAD_FIELDS}
          steps(stepName: $stepName, idempotencyKey: $idempotencyKey, status: $status) {
            ${STEP_FIELDS}
            history(limit: $stepHistoryLimit) {
              ${STEP_HISTORY_FIELDS}
            }
          }
          validationResults(options: {limit: $validationLimit}) {
            ${VALIDATION_RESULT_FIELDS}
          }
        }
      }
    `;

    const variables = {
      id: this.id,
      stepName: options.stepName || null,
      idempotencyKey: options.idempotencyKey || null,
      status: options.status || null,
      stepHistoryLimit: options.stepHistoryLimit || 50,
      validationLimit: options.validationLimit || 10
    };

    const data = await this.graphqlClient.query(query, variables);
    
    if (!data.thread) {
      throw new Error(`Thread not found: ${this.id}`);
    }

    return data.thread;
  }
}

/**
 * ArchivedStep - Represents a historical step with read-only access
 */
export class ArchivedStep {
  constructor(stepData, graphqlClient) {
    this.threadId = stepData.threadId;
    this.stepName = stepData.stepName;
    this.idempotencyKey = stepData.idempotencyKey;
    this.status = stepData.status;
    this.retryCount = stepData.retryCount;
    this.firstSeenAt = stepData.firstSeenAt;
    this.lastUpdatedAt = stepData.lastUpdatedAt;
    this.latestStepID = stepData.latestStepID;
    this.previousStep = stepData.previousStep;
    this.verified = stepData.verified;
    this.verificationError = stepData.verificationError;
    this.lastExecution = stepData.history && stepData.history.length > 0 ? stepData.history[0] : null;
    this.graphqlClient = graphqlClient;
  }

  /**
   * Get sub-steps for this step
   * @returns {Promise<Array<SubStep>>}
   */
  async subSteps() {
    const query = `
      query GetStepSubSteps(
        $threadId: ID!
        $stepName: String!
        $idempotencyKey: String
      ) {
        thread(id: $threadId) {
          steps(stepName: $stepName, idempotencyKey: $idempotencyKey) {
            subSteps {
              ${SUB_STEP_FIELDS}
            }
          }
        }
      }
    `;

    const variables = {
      threadId: this.threadId,
      stepName: this.stepName,
      idempotencyKey: this.idempotencyKey || null
    };

    const data = await this.graphqlClient.query(query, variables);
    
    if (!data.thread || !data.thread.steps || data.thread.steps.length === 0) {
      return [];
    }

    return data.thread.steps[0].subSteps || [];
  }

  /**
   * Get history for this step
   * @param {Object} options - History query options
   * @param {number} options.limit - Maximum number of records (default: 100)
   * @param {number} options.offset - Offset for pagination (default: 0)
   * @param {string} options.startAt - ISO timestamp to filter from
   * @param {string} options.endAt - ISO timestamp to filter to
   * @param {string} options.activityType - Filter by activity type
   * @param {string} options.actor - Filter by actor
   * @returns {Promise<Array<StepHistory>>}
   */
  async history(options = {}) {
    const query = `
      query GetStepHistory(
        $threadId: String!
        $stepName: String!
        $idempotencyKey: String
        $limit: Int
        $offset: Int
        $startAt: String
        $endAt: String
        $activityType: String
        $actor: String
      ) {
        stepHistory(
          threadId: $threadId
          stepName: $stepName
          idempotencyKey: $idempotencyKey
          limit: $limit
          offset: $offset
          startAt: $startAt
          endAt: $endAt
          activityType: $activityType
          actor: $actor
        ) {
          ${STEP_HISTORY_FIELDS}
        }
      }
    `;

    const variables = {
      threadId: this.threadId,
      stepName: this.stepName,
      idempotencyKey: this.idempotencyKey || null,
      limit: options.limit || 100,
      offset: options.offset || 0,
      startAt: options.startAt || null,
      endAt: options.endAt || null,
      activityType: options.activityType || null,
      actor: options.actor || null
    };

    const data = await this.graphqlClient.query(query, variables);
    
    if (!data.stepHistory) {
      return [];
    }

    return data.stepHistory;
  }
}

/**
 * GraphQLClient - Simple GraphQL client with authentication
 */
export class GraphQLClient {
  constructor(graphqlUrl, apiKey) {
    this.graphqlUrl = graphqlUrl;
    this.apiKey = apiKey;
  }

  /** Derive the Engine REST base URL from the GraphQL URL. */
  getBaseUrl() {
    return this.graphqlUrl.replace(/\/graphql\/?$/, '');
  }

  /** Execute an authenticated REST GET against the Engine API. */
  async restGet(path, params = {}) {
    const url = new URL(`${this.getBaseUrl()}${path}`);
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === '') continue;
      if (Array.isArray(v)) {
        if (v.length > 0) url.searchParams.set(k, v.join(','));
      } else {
        url.searchParams.set(k, String(v));
      }
    }
    const response = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...(this.apiKey ? { 'X-API-Key': this.apiKey } : {})
      },
      credentials: 'same-origin'
    });
    const text = await response.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* ignore */ }
    if (!response.ok) {
      const msg = (parsed && (parsed.message || parsed.error)) || `${response.status} ${response.statusText}`;
      const error = new Error(`Profile API request failed: ${msg}`);
      error.status = response.status;
      error.code = response.status === 429 ? 'THREADIFY_ALLOWANCE_EXCEEDED' : 'THREADIFY_HTTP_ERROR';
      throw error;
    }
    return parsed;
  }

  /**
   * Execute a GraphQL query
   * @param {string} query - GraphQL query string
   * @param {Object} variables - Query variables
   * @returns {Promise<Object>} - Query result data
   */
  async query(query, variables = {}) {
    try {
      const response = await fetch(this.graphqlUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.apiKey ? { 'X-API-Key': this.apiKey } : {})
        },
        credentials: 'same-origin',
        body: JSON.stringify({
          query,
          variables
        })
      });

      if (!response.ok) {
        const error = new Error(`GraphQL request failed: ${response.status} ${response.statusText}`);
        error.status = response.status;
        error.code = response.status === 429 ? 'THREADIFY_ALLOWANCE_EXCEEDED' : 'THREADIFY_HTTP_ERROR';
        throw error;
      }

      const result = await response.json();

      if (result.errors) {
        throw new Error(`GraphQL errors: ${JSON.stringify(result.errors)}`);
      }

      return result.data;
    } catch (error) {
      console.error('[GraphQL] Query failed:', error);
      throw error;
    }
  }
}

/**
 * DataRetriever - Main entry point for archived data access
 */
export class DataRetriever {
  constructor(graphqlUrl, apiKey) {
    this.graphqlClient = new GraphQLClient(graphqlUrl, apiKey);
  }

  /**
   * Get a thread by ID
   * @param {string} threadId - Thread ID
   * @returns {Promise<ArchivedThread>}
   */
  async getThread(threadId) {
    const query = `
      query GetThread($id: ID!) {
        thread(id: $id) {
          ${THREAD_FIELDS}
        }
      }
    `;

    const data = await this.graphqlClient.query(query, { id: threadId });
    
    if (!data.thread) {
      throw new Error(`Thread not found: ${threadId}`);
    }

    return new ArchivedThread(data.thread, this.graphqlClient);
  }

  /**
   * Find the first matching thread, or null.
   * @param {Object<string, string>} refs - Exactly one ref pair, e.g. {order_id: 'ORD-1001'}
   * @returns {Promise<ArchivedThread|null>}
   */
  async getThreadByRef(refs) {
    const { refKey, refValue } = referencePair(refs);
    const query = `
      query GetThreadByRef($refKey: String, $refValue: String!) {
        threadsByRef(refKey: $refKey, refValue: $refValue) {
          threads {
            ${THREAD_FIELDS}
          }
        }
      }
    `;

    const data = await this.graphqlClient.query(query, { refKey, refValue });
    
    if (!data.threadsByRef || !data.threadsByRef.threads || data.threadsByRef.threads.length === 0) {
      return null;
    }

    // Return first match (could be extended to return all matches)
    return new ArchivedThread(data.threadsByRef.threads[0], this.graphqlClient);
  }

  /**
   * Find matching threads with optional server-side filters and pagination.
   * @param {Object<string, string>} refs - Exactly one ref pair
   * @param {Object} options - status, startedAfter, startedBefore, limit, offset
   * @returns {Promise<Array<ArchivedThread>>}
   */
  async getThreadsByRef(refs, { status, startedAfter, startedBefore, limit, offset } = {}) {
    const { refKey, refValue } = referencePair(refs);
    const query = `
      query GetThreadsByRef(
        $refKey: String
        $refValue: String!
        $status: String
        $startedAfter: String
        $startedBefore: String
        $limit: Int
        $offset: Int
      ) {
        threadsByRef(
          refKey: $refKey
          refValue: $refValue
          status: $status
          startedAfter: $startedAfter
          startedBefore: $startedBefore
          limit: $limit
          offset: $offset
        ) {
          threads {
            ${THREAD_FIELDS}
          }
        }
      }
    `;

    const variables = {
      refKey,
      refValue,
      status: status || null,
      startedAfter: startedAfter || null,
      startedBefore: startedBefore || null,
      limit: limit || 50,
      offset: offset || 0
    };

    const data = await this.graphqlClient.query(query, variables);
    
    if (!data.threadsByRef || !data.threadsByRef.threads) {
      return [];
    }

    return data.threadsByRef.threads.map(threadData => 
      new ArchivedThread(threadData, this.graphqlClient)
    );
  }

  /**
   * Get thread chain starting from any thread
   * @param {string} startThreadId - Starting thread ID (can be any thread in the chain)
   * @param {number} maxDepth - Maximum depth to traverse downward (default: 3)
   * @returns {Promise<Array<ArchivedThread>>} - Thread chain from starting thread to descendants
   */
  async getThreadChain(startThreadId, maxDepth = 3) {
    const query = `
      query GetThreadChain($rootId: ID!, $maxDepth: Int) {
        threadChain(rootId: $rootId, maxDepth: $maxDepth) {
          ${THREAD_FIELDS}
        }
      }
    `;

    const data = await this.graphqlClient.query(query, { rootId: startThreadId, maxDepth });
    
    if (!data.threadChain) {
      return [];
    }

    return data.threadChain.map(threadData => 
      new ArchivedThread(threadData, this.graphqlClient)
    );
  }

  /**
   * Fetch evaluated sectioned profile data for an entity.
   * @param {string} slug - Profile slug (e.g. 'customers')
   * @param {string} refValue - Entity reference value (e.g. 'cust_123')
   * @param {Object} [options] - { sections?: string[], range?: '7d'|'30d'|'90d'|'all', version?: number }
   */
  async getProfile(slug, refValue, { sections, range, version } = {}) {
    if (!slug || !refValue) {
      throw new TypeError('slug and refValue are required');
    }
    const path = `/v1/profiles/${encodeURIComponent(slug)}/entities/${encodeURIComponent(refValue)}`;
    return this.graphqlClient.restGet(path, { sections, range, version });
  }

  /**
   * Fetch one named section of an entity's profile data.
   * @param {string} slug - Profile slug
   * @param {string} refValue - Entity reference value
   * @param {string} section - Section key (e.g. 'billing')
   * @param {Object} [options] - { range?: '7d'|'30d'|'90d'|'all', version?: number }
   */
  async getProfileSection(slug, refValue, section, { range, version } = {}) {
    if (!slug || !refValue || !section) {
      throw new TypeError('slug, refValue, and section are required');
    }
    const path = `/v1/profiles/${encodeURIComponent(slug)}/entities/${encodeURIComponent(refValue)}/sections/${encodeURIComponent(section)}`;
    return this.graphqlClient.restGet(path, { range, version });
  }

  /**
   * List or incrementally export entity profiles with sectioned data (for ETLs & batch sync).
   * @param {string} slug - Profile slug
   * @param {Object} [options] - { sections?, range?, version?, updatedSince?, limit?, offset?, includeData? }
   */
  async listProfileEntities(slug, { sections, range, version, updatedSince, limit, offset, includeData } = {}) {
    if (!slug) {
      throw new TypeError('slug is required');
    }
    const path = `/v1/profiles/${encodeURIComponent(slug)}/entities`;
    return this.graphqlClient.restGet(path, {
      sections,
      range,
      version,
      updated_since: updatedSince instanceof Date ? updatedSince.toISOString() : updatedSince,
      limit,
      offset,
      include_data: includeData === false ? 'false' : undefined
    });
  }
}
