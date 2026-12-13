import { GrpcWebFetchTransport } from '@protobuf-ts/grpcweb-transport';
import { RpcSocket } from './RpcSocket.js';
import { engineEndpoints } from './Endpoints.js';

/** Unary gRPC-Web uses only the scoped grant, including for same-origin calls. */
export class GrpcWebSocket extends RpcSocket {
  constructor(engineUrl) {
    engineEndpoints(engineUrl);
    if (typeof globalThis.fetch !== 'function') throw new Error('gRPC-Web requires fetch');
    super(new GrpcWebFetchTransport({
      baseUrl: new URL(engineUrl).href.replace(/\/+$/, ''),
      format: 'binary',
      fetchInit: { credentials: 'omit', redirect: 'error' }
    }));
  }

  async dispatch(...args) {
    try { return await super.dispatch(...args); }
    catch (error) {
      // grpc-message is percent-encoded on the wire. protobuf-ts 2.x leaves
      // that value encoded when reporting both header and trailer errors.
      if (typeof error.code === 'string') {
        try { error.message = decodeURIComponent(error.message); } catch { /* Keep malformed details readable. */ }
      }
      throw error;
    }
  }
}
