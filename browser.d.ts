export { Connection, ThreadInstance, Notification } from './index.js';
export type { StepScope, KeyedStepScope, SubStepScope, StepResult, StepContext } from './index.js';
import type { Connection, ThreadInstance, StepContext, StepResult } from './index.js';

export interface BrowserGrant {
  token: string;
  expires_at: string;
}

export interface BrowserConnectOptions {
  /** grpc uses binary gRPC-Web unary calls with scoped grants and no cookies. Default: websocket. */
  transport?: 'websocket' | 'grpc';
  /** Same-origin application proxy for archived GraphQL reads (the browser never holds the service key). */
  graphqlUrl?: string;
  serviceName?: string;
  debug?: boolean;
  getAccessToken(): Promise<BrowserGrant> | BrowserGrant;
}

export class ThreadifyBrowser {
  /** @param engineUrl - Your Engine's base URL, e.g. https://threadify.example.com */
  static connect(engineUrl: string, options: BrowserConnectOptions): Promise<Connection>;
  static autoCapture(options: BrowserAutoCaptureOptions): BrowserAutoCapture;
}

/** Records steps for elements marked with data-threadify-step; everything else is ignored. */
export interface BrowserAutoCaptureOptions {
  thread: ThreadInstance;
  root?: Document | Element;
  events?: Array<'click' | 'submit' | 'change'>;
  onError?: (error: Error) => void;
  onRecorded?: (action: { step: string; context: StepContext; eventType: string; path: string; result?: StepResult }) => void;
}

export class BrowserAutoCapture {
  constructor(options: BrowserAutoCaptureOptions);
  /** Record a component's marked elements on its own thread. */
  scope(root: Element, options?: { thread?: ThreadInstance }): () => void;
  stop(): void;
}

export default ThreadifyBrowser;
