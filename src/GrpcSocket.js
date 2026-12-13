import { GrpcTransport } from '@protobuf-ts/grpc-transport';
import { credentials } from '@grpc/grpc-js';
import { RpcSocket } from './RpcSocket.js';
import { engineEndpoints } from './Endpoints.js';

/** Native HTTP/2 gRPC; HTTPS always uses TLS and never falls back to plaintext. */
export class GrpcSocket extends RpcSocket {
  constructor(engineUrl) {
    engineEndpoints(engineUrl);
    const address = new URL(engineUrl);
    const transport = new GrpcTransport({
      host: `${address.hostname}:${address.port || (address.protocol === 'https:' ? '443' : '80')}`,
      channelCredentials: address.protocol === 'https:' ? credentials.createSsl() : credentials.createInsecure(),
      clientOptions: {
        'grpc.enable_retries': 0,
        'grpc.max_receive_message_length': 2 * 1024 * 1024,
        'grpc.max_send_message_length': 2 * 1024 * 1024
      }
    });
    super(transport, { watch: true, pathPrefix: address.pathname.replace(/^\/+|\/+$/g, '') });
  }
}
