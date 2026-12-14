# Threadify SDK

**Every customer request tells a story. Turn it into intelligence.**

Threadify turns customer requests into live execution graphs. Support answers "what happened?" in seconds. Operations validates business logic in real-time. AI agents act with complete context.

## 📚 Documentation

**For complete documentation, installation guide, and examples:**

👉 **[docs.threadify.dev/core-concepts](https://docs.threadify.dev/core-concepts)**

## 🏠 Homepage

👉 **[threadify.dev](https://threadify.dev)**

## Quick Install

```bash
npm install @threadify/sdk
```

## Connect to your Engine

```javascript
import { Threadify } from '@threadify/sdk';

const connection = await Threadify.connect(
  'https://threadify.example.com', // your Engine URL
  process.env.THREADIFY_API_KEY,
  'my-service'
);
```

The Engine URL is required: Threadify is self-hosted, so there is no default
Engine. Use the URL from **Settings → Engine**. The SDK derives the WebSocket and
GraphQL paths from it, and keeps reverse-proxy prefixes such as
`https://example.com/threadify`. `Threadify.create({ engineUrl, apiKey, serviceName })`
takes the same URL.

## Record a step

Wrap a synchronous or asynchronous operation. You can use an application key
without opening a thread first.

```javascript
const payment = await connection.step('order:123', 'charge', () => charge(order));
```

The SDK sends one report after the callback finishes, including its start and
finish times. The Engine creates or resumes the thread by key at that point.
A new key creates a free-form thread unless you supply `ctx.thread({ rulebook })`.
For an existing internal ID, use `connection.step({ threadId }, name, fn)`.
This requires write access and never joins or creates a thread. The SDK never
replays the callback or retries with another API.

The callback's return value goes back to your application. Only explicitly
attached data is sent. A normal return defaults to success. A throw or rejection
reports `error` and rethrows the original exception. The default error message is
`Operation errored`. Set a safe message with `ctx.failed()` or `ctx.error()` to
override it. A reporting failure rejects the step without replaying the work.
If both fail, the original exception takes precedence.

```javascript
const payment = await connection.step('order:123', 'charge', async ctx => {
  ctx.thread({ label: 'Order 123', rulebook: 'orders' });
  ctx.idempotencyKey(attemptId);
  await ctx.step('validate_cart', () => validateCart(order));
  const payment = await charge(order);
  ctx.addContext({ paymentId: payment.id });
  if (payment.declined) ctx.failed('Card declined');
  else ctx.success('Payment collected');
  return payment;
});
```

`ctx.success()`, `ctx.failed()` and `ctx.error()` are optional local marks.
They do not end the callback or send a request. Await each `ctx.step()` inside
the parent callback. Sub-steps are one level deep and travel with the parent.
The SDK ignores children finishing after their parent. A process exit before
completion loses the buffered event. Await every step before closing the connection.
During shutdown, `connection.close()` waits up to five seconds by default for
active callbacks and pending requests to finish.

## Run a step only when Threadify triggers it

Register the callback once on the shared connection at startup. In a rulebook,
call `ctx.triggerStep("send_receipt", { orderId })` to queue it. The SDK runs
the callback on dispatch and checkpoints `send_receipt` when it succeeds.

```js
import { Threadify, step } from "@threadify/sdk";

const sendReceipt = step("send_receipt", async ctx => {
  await emailReceipt(ctx.input.orderId, { idempotencyKey: ctx.run.id });
  ctx.success("Receipt sent");
}, { triggerOnly: true });

const conn = await Threadify.connect(engineUrl, apiKey, "orders", {
  steps: [sendReceipt],
});
```

A thrown error allows a retry. Use `ctx.failed` for a permanent rejection. Inside the callback, `await ctx.step(name, fn)` saves an additional checkpoint. See the [matching rulebook](https://docs.threadify.dev/core-concepts/jobs/triggered-steps#trigger-it-from-a-rule).

## Opt in to gRPC

An Engine that supports the versioned SDK RPC service accepts native gRPC from
Node and gRPC-Web from browsers. Select the transport explicitly:

```javascript
const connection = await Threadify.connect(
  'https://threadify.example.com',
  process.env.THREADIFY_API_KEY,
  'orders-service',
  { transport: 'grpc' }
);
```

The same `thread()`, `step()`, `can()`, `waitFor()`, subscriptions and archived
read APIs apply. Unary calls carry typed protobuf requests; native server events
use a separate server stream and acknowledgements remain unary. Caller deadlines
and abort signals cancel the corresponding RPC. GraphQL still serves archived
reads. HTTPS uses TLS, including certificate verification.

WebSocket remains the default during migration. A gRPC connection failure is
reported directly; the SDK never falls back or automatically replays operations.
Use an Engine that exposes HTTP/2 gRPC at the same base URL, including its proxy
prefix. If the Engine runs multiple replicas, configure session affinity for all
RPCs using the `x-threadify-session` metadata returned by `Connect`; sessions
belong to one Engine instance. Reconnect explicitly after an expired or lost
session and retain application idempotency keys when retrying writes.

## Use in a browser

The same package has a browser entry point. Your application backend keeps the
service API key and asks the Engine for a short-lived grant for the signed-in
user's specific thread key and actions. The browser receives only that grant.

Configure the Engine with `THREADIFY_BROWSER_ORIGINS=https://app.example.com`
(comma-separated for more than one exact origin). HTTP origins are accepted only
for localhost or loopback development.

On your authenticated backend route, request a grant from the Engine:

```javascript
const response = await fetch(`${engineUrl}/v1/browser-tokens`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-API-Key': process.env.THREADIFY_API_KEY
  },
  body: JSON.stringify({
    origin: 'https://app.example.com',
    actions: ['startThread', 'recordThreadEvent', 'can', 'waitFor'],
    thread_keys: [`order:${orderId}`],
    thread_ids: [],
    ttl_seconds: 300
  })
});
// Return the Engine's { token, expires_at } JSON to this signed-in user.
```

The backend must authorize the user for `orderId` before issuing the grant.
Then use it in the browser:

```javascript
import { ThreadifyBrowser } from '@threadify/sdk/browser';

const connection = await ThreadifyBrowser.connect('https://engine.example.com', {
  getAccessToken: async () => {
    const response = await fetch('/api/threadify/browser-token', { credentials: 'same-origin' });
    if (!response.ok) throw new Error('Could not obtain Threadify access');
    return response.json();
  }
});

const thread = await connection.thread(`order:${orderId}`);
await thread.step('order_placed', ctx => ctx.addContext({ orderId }));
```

A browser can also call `connection.step(key, name, fn)` directly when the grant
allows both `startThread` and `recordThreadEvent` for that key.

Add `transport: 'grpc'` to these browser options to use binary gRPC-Web. The
browser connects directly to the Engine using the same scoped grant and grant
renewal callback. Requests omit cookies, reject redirects, and require the
Engine's origin allowlist and gRPC-Web CORS configuration. Browser operations
are unary, including waits; no native browser HTTP/2 or WebSocket is required.

### Mark elements instead of writing JavaScript

Every browser step is declared in your code. `thread.step(...)` is one way;
marking an element with `data-threadify-step` is the other. Auto capture
records a step when a marked element is clicked, a marked form is submitted, or
a marked field changes. Everything else on the page is ignored.

```html
<button data-threadify-step="order_placed" data-threadify-context-order-id="ORD-12345">
  Place order
</button>
```

```javascript
const capture = ThreadifyBrowser.autoCapture({ thread });

// Optional: a component can record its marked elements on its own thread.
const dispose = capture.scope(checkoutElement, { thread: checkoutThread });

dispose();
capture.stop();
```

`data-threadify-context-<name>` attributes on the marked element or its
ancestors add context to the step (`-` becomes `_`).
Inside a marked form, mark inputs with `data-threadify-context="fieldName"` to
add their values on submit; password and file inputs are skipped. Auto capture does not
read unmarked input values. Capture continues across SPA route changes while
the registered root stays mounted; re-register component scopes on mount and
dispose them on unmount. For full-page navigation, resume the same thread key
on each page.

The SDK renews the grant before it expires by calling `getAccessToken` again.
The Engine checks the grant, origin, source key, action, and thread scope on
every browser operation. Browser grants do not enable global notifications or
Engine GraphQL reads. For archived reads, set `graphqlUrl` to a same-origin
application endpoint that authenticates the user and enforces thread access
before proxying approved queries. Do not expose an unrestricted service-key
GraphQL proxy to the browser.

## Track a workflow

```javascript
// Create or resume a thread by an application-owned key.
const thread = await connection.thread('order:ORD-12345', { label: 'Order checkout' });

const ctx = await thread.step('order_placed', ctx => {
  ctx.addContext({ orderId: 'ORD-12345', amount: 99.99 });
  ctx.serviceName('checkout');
  ctx.waitFor({ timeout: 5000 });
  return ctx;
});
console.log(ctx.result.stepId, ctx.result.validation);
```

Use `ctx.waitFor()` to request rulebook validation with the report. The SDK
populates `ctx.result` after the report is acknowledged. A callback can return
the context if the caller needs that result. By default the idempotency key is
derived from the step name and context. Use `ctx.idempotencyKey(key)` to identify
a specific attempt.

## Read the checkout example

Set `THREADIFY_ENGINE_URL` and `THREADIFY_API_KEY` in your environment. From
the SDK checkout, run `node examples/customer-checkout-example.js`. Pass the
printed thread ID to `node examples/data-retriever-example.js <thread-id>`
to inspect the recorded steps, payment history and validation results.
The Engine archives history and substeps asynchronously. If you run the reader
immediately after checkout, those details can take a few seconds to appear.

## Check before acting, wait for what happened

```javascript
// Looking forward: may this step run next? Runs the rulebook's `before` rules
// with the data the step will carry, and reserves the step for this caller.
const grant = await thread.can('issue_refund', { context: { amount: 250 } });
await thread.step('issue_refund', ctx => {
  ctx.addContext({ amount: 250 });
  return refunds.create({ amount: 250 });
});

// Looking back: wait until a step has happened and been judged correct
// (it succeeded and every rule on it passed), from this service or another.
await thread.waitFor('funds_settled');
```

`can()` throws `THREADIFY_PERMISSION_DENIED` when a rule says no. While a
reservation is open, another caller's `can()` for the same step waits. Call
`grant.cancel()` if you decide not to act.

`waitFor()` throws `THREADIFY_VALIDATION_VIOLATED`, `THREADIFY_STEP_FAILED` or
`THREADIFY_VALIDATION_UNAVAILABLE` when the step isn't correct. Pass
`{ stepId }` to wait on one exact event, for example `error.stepId` after a
`ctx.waitFor()` report timed out.

See [docs.threadify.dev](https://docs.threadify.dev) for rulebooks, joining
threads, the Data Retrieval API, real-time notifications, standalone
OpenTelemetry bridging (`threadify-otel`), and step waits.

## Support

- 📖 **Documentation**: [docs.threadify.dev](https://docs.threadify.dev)
- 📧 **Email**: [support@threadify.dev](mailto:support@threadify.dev)

## License

MIT
