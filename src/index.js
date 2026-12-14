import WebSocket from 'ws';
import { Connection, ThreadInstance, connectionClosedError } from './Thread.js';
import { Notification } from './Notification.js';
import { DataRetriever } from './DataRetriever.js';
import { engineEndpoints } from './Endpoints.js';
import { GrpcSocket } from './GrpcSocket.js';
import { step, NonRetryableError, markSdkConnected } from './Jobs.js';

/**
 * @typedef {Object} ThreadifyConnectOptions
 * @property {boolean} [debug=false] - Enable debug logging
 * @property {number} [maxInFlight=10] - Maximum number of unACKed notifications (1-100)
 * @property {'websocket'|'grpc'} [transport='websocket'] - Explicit transport selection; never falls back
 * @property {Array<import('../index.js').TriggeredStepDefinition>} [steps=[]] - Triggered steps to register on connect
 * @property {number} [stepConcurrency=10] - Maximum concurrent triggered step runs for this worker (1-100)
 */

/**
 * Threadify SDK - Main entry point for connecting to Threadify Engine
 * @example
 * import { Threadify } from '@threadify/sdk';
 * 
 * // Connect to your Engine; the SDK derives its WebSocket and GraphQL paths.
 * const connection = await Threadify.connect('https://threadify.example.com', 'api-key', 'my-service');
 *
 * // With options
 * const connection = await Threadify.connect('https://threadify.example.com', 'api-key', 'my-service', {
 *   debug: true
 * });
 */
export class Threadify {
  /** Access level enum: external parties (default for inviteParty) */
  static get FOR_EXTERNAL() { return 'external'; }
  /** Access level enum: read-only observer */
  static get FOR_OBSERVER() { return 'observer'; }
  /** Access level enum: active participant */
  static get FOR_PARTICIPANT() { return 'participant'; }

  /**
   * Connect to Threadify Engine
   * @param {string} engineUrl - Your Engine's base URL, e.g. https://threadify.example.com
   * @param {string} apiKey - Your API key
   * @param {string} [serviceName] - Optional service name for identification
   * @param {ThreadifyConnectOptions} [options={}] - Connection options
   * @returns {Promise<import('./Thread.js').Connection>} Connected Connection instance
   * @throws {Error} When the Engine URL or API key is invalid or missing
   * @example
   * const connection = await Threadify.connect('https://threadify.example.com', 'your-api-key', 'payment-service', {
   *   debug: true
   * });
   */
  static async connect(engineUrl, apiKey, serviceName = null, options = {}) {
    const { wsUrl, graphqlUrl } = engineEndpoints(engineUrl);
    if (!apiKey || typeof apiKey !== 'string') {
      throw new Error('API key is required and must be a string');
    }
    if (options && ['engineUrl', 'url', 'wsUrl', 'graphqlUrl'].some(key => options[key] !== undefined)) {
      throw new Error('Pass the Engine URL as the first argument to connect(); url, wsUrl and graphqlUrl options were removed');
    }

    const {
      debug = false,
      maxInFlight = 10,
      transport = 'websocket',
      steps = [],
      stepConcurrency = 10
    } = options;

    if (!['websocket', 'grpc'].includes(transport)) throw new TypeError('transport must be websocket or grpc');

    // Validate maxInFlight
    if (maxInFlight < 1 || maxInFlight > 100) {
      throw new Error('maxInFlight must be between 1 and 100');
    }
    if (steps !== undefined && !Array.isArray(steps)) {
      throw new TypeError('steps must be an array of step(...) definitions');
    }
    if (!Number.isInteger(stepConcurrency) || stepConcurrency < 1 || stepConcurrency > 100) {
      throw new TypeError('stepConcurrency must be an integer between 1 and 100');
    }
    markSdkConnected();

    return new Promise((resolve, reject) => {
      const ws = transport === 'grpc' ? new GrpcSocket(engineUrl) : new WebSocket(wsUrl);
      // Initialize Connection with GraphQL URL, debug flag, and maxInFlight
      const connection = new Connection(ws, apiKey, serviceName, graphqlUrl, debug, maxInFlight);

      let settled = false;
      let timeout;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
      };
      ws.on('open', () => {
        // Send connect message with maxInFlight
        const connectMessage = {
          action: 'connect',
          apiKey,
          serviceName,
          maxInFlight
        };

        connection._debugLog('WebSocket opened, sending connect message with maxInFlight:', maxInFlight);
        ws.send(JSON.stringify(connectMessage));
      });

      // Set up one-time handler for connect response only
      const connectHandler = (data) => {
        try {
          const message = JSON.parse(data.toString());
          connection._debugLog('Received message:', message.action);

          // Handle connect response
          if (message.action === 'connect') {
            ws.off('message', connectHandler); // Remove this handler after connect
            if (message.status === 'success') {
              connection.isConnected = true;
              connection._debugLog('Connection successful');
              clearTimeout(timeout);
              if (steps.length > 0) {
                connection._jobRunner.register(steps, stepConcurrency).then(
                  () => {
                    settled = true;
                    resolve(connection);
                  },
                  (regErr) => {
                    connection.isConnected = false;
                    ws.close();
                    fail(regErr);
                  }
                );
              } else {
                settled = true;
                resolve(connection);
              }
            } else {
              fail(new Error(message.message || 'Connection failed'));
              ws.close();
            }
          }
        } catch (e) {
          connection._debugLog('Failed to parse WebSocket message:', e.message);
          if (debug) {
            console.error('[DEBUG] Raw data:', data.toString());
          }
        }
      };
      
      ws.on('message', connectHandler);

      // A denied HTTP upgrade is a policy response, not an opaque network failure.
      ws.on('unexpected-response', (_request, response) => {
        const error = new Error(`Threadify connection rejected: HTTP ${response.statusCode}`);
        error.status = response.statusCode;
        error.code = response.statusCode === 429 ? 'THREADIFY_ALLOWANCE_EXCEEDED' : response.statusCode === 503 ? 'THREADIFY_LICENSE_UNAVAILABLE' : 'THREADIFY_HTTP_ERROR';
        response.resume();
        fail(error);
        ws.close();
      });

      ws.on('error', (error) => {
        fail(new Error(`${transport === 'grpc' ? 'gRPC' : 'WebSocket'} error: ${error.message}`));
      });

      ws.on('close', (code, reason) => {
        fail(connectionClosedError(code, reason));
        connection.isConnected = false;
      });

      // Timeout after 10 seconds
      timeout = setTimeout(() => {
        if (!settled) {
          fail(new Error('Connection timeout'));
          ws.close();
        }
      }, 10000);
    });
  }

  /**
   * Create a new Threadify instance with custom configuration
   * @param {Object} config - Configuration object
   * @param {string} config.engineUrl - Your Engine's base URL (required)
   * @param {string} config.apiKey - Your API key
   * @param {string} [config.serviceName] - Service name
   * @param {boolean} [config.debug] - Enable debug logging
   * @param {number} [config.maxInFlight] - Maximum unACKed notifications
   * @param {Array<import('../index.js').TriggeredStepDefinition>} [config.steps] - Trigger-only steps
   * @param {number} [config.stepConcurrency] - Maximum concurrent triggered runs
   * @returns {Object} - Threadify instance with connect method
   */
  static create(config) {
    return {
      connect: (serviceName = config.serviceName) => {
        return Threadify.connect(config.engineUrl, config.apiKey, serviceName, {
          debug: config.debug,
          maxInFlight: config.maxInFlight,
          transport: config.transport,
          steps: config.steps,
          stepConcurrency: config.stepConcurrency
        });
      }
    };
  }
}

// Export for CommonJS compatibility
export default Threadify;

// Export classes and step helpers for direct usage (DataRetriever is now internal)
export { Connection, ThreadInstance, Notification, step, NonRetryableError };
