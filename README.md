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
await thread.step('order_placed').addContext({ orderId }).success();
```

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

await thread.step('order_placed')
  .addContext({ orderId: 'ORD-12345', amount: 99.99 })
  .success();
```

## Check before acting, wait for what happened

```javascript
// Looking forward: may this step run next? Runs the rulebook's `before` rules
// with the data the step will carry, and reserves the step for this caller.
const grant = await thread.can('issue_refund', { context: { amount: 250 } });
await refunds.create({ amount: 250 });
await thread.step('issue_refund').addContext({ amount: 250 }).success(); // uses up the reservation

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
`success('', { waitFor: true })` report timed out.

See [docs.threadify.dev](https://docs.threadify.dev) for contracts, joining
threads, the Data Retrieval API, real-time notifications, standalone
OpenTelemetry bridging (`threadify-otel`), and step waits.

## Support

- 📖 **Documentation**: [docs.threadify.dev](https://docs.threadify.dev)
- 📧 **Email**: [support@threadify.dev](mailto:support@threadify.dev)

## License

MIT
