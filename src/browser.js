import { Connection, ThreadInstance, connectionClosedError } from './Thread.js';
import { Notification } from './Notification.js';
import { engineEndpoints } from './Endpoints.js';
import { request } from './Wait.js';
import { BrowserAutoCapture } from './BrowserAutoCapture.js';
import { GrpcWebTransport } from './GrpcWebTransport.js';

function validGrant(value) {
  const grant = value;
  if (!grant || typeof grant.token !== 'string' || !grant.token.startsWith('tfb_') ||
      !Number.isFinite(Date.parse(grant.expires_at)) || Date.parse(grant.expires_at) <= Date.now()) {
    throw new TypeError('getAccessToken must return an unexpired { token, expires_at } browser grant');
  }
  return grant;
}

function scheduleRenewal(connection, getAccessToken, expiry) {
  connection._browserRenewalCleanup?.();
  const expiresAt = Date.parse(expiry);
  const remaining = expiresAt - Date.now();
  const delay = Math.max(1000, remaining - Math.min(30000, remaining / 2));
  const timer = setTimeout(async () => {
    connection._browserRenewalCleanup?.();
    if (!connection.isConnected) return;
    try {
      const grant = validGrant(await getAccessToken());
      await request(connection, { action: 'renewBrowserToken', browserToken: grant.token });
      scheduleRenewal(connection, getAccessToken, grant.expires_at);
    } catch (error) {
      connection._debugLog('Browser grant renewal failed:', error);
      connection.rpc.close();
    }
  }, delay);
  const clear = () => clearTimeout(timer);
  connection._browserRenewalCleanup = () => { clearTimeout(timer); connection.rpc.off('close', clear); };
  connection.rpc.on('close', clear);
}

/** Browser entry point for the same Threadify SDK. The service key stays on your backend. */
export class ThreadifyBrowser {
  static autoCapture(options) { return new BrowserAutoCapture(options); }

  /**
   * @param {string} engineUrl - Your Engine's base URL, e.g. https://threadify.example.com
   * @param {object} options - getAccessToken (required), serviceName, debug, and graphqlUrl:
   *   your app's same-origin GraphQL proxy for archived reads (the browser never holds the service key).
   */
  static async connect(engineUrl, { getAccessToken, graphqlUrl, serviceName = null, debug = false, ...rest } = {}) {
    if (rest.engineUrl !== undefined || rest.wsUrl !== undefined) {
      throw new Error('Pass the Engine URL as the first argument to ThreadifyBrowser.connect(); engineUrl and wsUrl options were removed');
    }
    if (rest.transport !== undefined) {
      throw new Error('The transport option was removed; ThreadifyBrowser uses gRPC-Web exclusively');
    }
    const { engineUrl: normalizedUrl } = engineEndpoints(engineUrl);
    if (typeof getAccessToken !== 'function') throw new TypeError('getAccessToken is required');
    const parsedUrl = new URL(normalizedUrl);
    if (parsedUrl.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsedUrl.hostname)) {
      throw new Error('Browser connections require HTTPS outside loopback development');
    }
    if (graphqlUrl && globalThis.location && new URL(graphqlUrl, globalThis.location.href).origin !== globalThis.location.origin) {
      throw new Error('graphqlUrl must be a same-origin application endpoint');
    }
    const grant = validGrant(await getAccessToken());
    return new Promise((resolve, reject) => {
      const rpc = new GrpcWebTransport(normalizedUrl);
      // Archived reads require a same-origin application GraphQL proxy.
      const connection = new Connection(rpc, null, serviceName, graphqlUrl || null, debug);
      let settled = false;
      const timeout = setTimeout(() => fail(new Error('Connection timeout')), 10000);
      const fail = error => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        rpc.close();
        reject(error);
      };
      rpc.on('open', () => rpc.send(JSON.stringify({ action: 'connect', browserToken: grant.token, serviceName })));
      const onMessage = data => {
        let response;
        try { response = JSON.parse(data.toString()); } catch { return; }
        if (response.action !== 'connect') return;
        rpc.off('message', onMessage);
        if (response.status !== 'success') {
          const error = new Error(response.message || 'Connection failed');
          if (response.code) error.code = response.code;
          return fail(error);
        }
        settled = true;
        clearTimeout(timeout);
        connection.isConnected = true;
        scheduleRenewal(connection, getAccessToken, grant.expires_at);
        resolve(connection);
      };
      rpc.on('message', onMessage);
      rpc.on('error', error => fail(error));
      rpc.on('close', (code, reason) => fail(connectionClosedError(code, reason)));
    });
  }
}

export { Connection, ThreadInstance, Notification, BrowserAutoCapture };
export default ThreadifyBrowser;
