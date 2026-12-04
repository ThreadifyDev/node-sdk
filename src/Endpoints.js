// Shared address parsing for Node and browser transports. Every connection
// names its Engine: there is no default, hosted Engine.
export function engineEndpoints(engineUrl) {
  if (typeof engineUrl !== 'string' || !engineUrl.trim()) {
    throw new Error('engineUrl is required: pass your Threadify Engine URL, e.g. https://threadify.example.com');
  }
  let base;
  try { base = new URL(engineUrl.trim()); }
  catch { throw new Error('engineUrl must be an absolute HTTP or HTTPS URL'); }
  if (!['http:', 'https:'].includes(base.protocol) || !base.hostname || base.username || base.password || base.search || base.hash || /[?#]/.test(engineUrl)) {
    throw new Error('engineUrl must use HTTP or HTTPS without credentials, a query or a fragment');
  }
  const address = base.href.replace(/\/+$/, '');
  const socket = new URL(address + '/threads');
  socket.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  return { wsUrl: socket.href, graphqlUrl: address + '/graphql' };
}
