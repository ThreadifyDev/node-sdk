# Threadify SDK Documentation

Build business process graphs with context—track what happened, validate every step, and trigger context-aware actions.

## Installation

```bash
npm install @threadify/sdk
```

## Quick Start

```javascript
import { Threadify } from '@threadify/sdk';

// Connect to your Engine with your API key
const connection = await Threadify.connect('https://threadify.example.com', 'your-api-key', 'my-service');

// Run the work before reporting the first step on this key.
const order = await connection.step('order:ORD-12345', 'order_placed', async ctx => {
  ctx.thread({ label: 'Order checkout' });
  const order = await createOrder();
  ctx.addContext({ orderId: order.id, amount: order.amount });
  return order;
});

const payment = await connection.step('order:ORD-12345', 'payment_processed',
  () => processPayment(order));
```

---

The Engine URL is the first argument and is required: use the URL from
**Settings → Engine**. The SDK connects over native gRPC (or gRPC-Web in the
browser) and derives its GraphQL path automatically, including any proxy prefix.
`Threadify.create({ engineUrl, apiKey, serviceName })` takes the same URL.

### Immediate step lifecycle

`connection.step(key, name, fn)` creates or resumes the thread in its final
report. For an existing internal ID, call `connection.step({ threadId }, name, fn)`.
When you have a handle, use `thread.step(name, fn)`. All three forms require
a callback and return its value after the report is acknowledged. Sending the
report requires a compatible Engine. The SDK does not retry or join separately.

- `ctx.success(message)`, `ctx.failed(message)` and `ctx.error(message)` set a local
  outcome. They also accept a metadata object. The last mark wins on normal
  return. With no mark, a normal return counts as success.
- Exceptions are reported as errors and rethrown. The SDK sends a generic
  message unless you explicitly supply a failure or error message. It never
  automatically stores the return value or the exception.
- `ctx.addContext(data)` merges stringified fields for validation and metrics.
  `ctx.serviceName(name)` and `ctx.idempotencyKey(key)` apply to this report.
- `ctx.thread({ label, rulebook, role, refs, tags })` sets creation defaults when
  reporting by key. If you need a permission check before the callback, open
  the thread and call `thread.can()` first.
- `await ctx.step(name, fn)` measures a child and buffers its outcome on the
  parent. Each child supports local outcome marks and `addContext`. Await all
  children before returning. Use `ctx.subStep(name, payload, status)` for an
  already completed operation.
- `ctx.waitFor({ timeout, signal })` requests validation with the final report.
  After `await thread.step(...)`, the retained `ctx.result` holds the event ID
  and any requested validation.

## Create or resume by thread key

```javascript
// Create once, with creation defaults.
const thread = await connection.thread(sessionId, {
  label: 'Agent session',
  rulebook: 'agent_rulebook:3',
  refs: { customerId },
});

// Another request or worker only needs the application's session ID.
const resumed = await connection.thread(sessionId);
await resumed.step('tool_call', ctx => {
  ctx.idempotencyKey(toolCallId);
  ctx.addContext({ tool: 'search' });
  return search(query);
});
```

`thread(threadKey, options?)` atomically creates or resumes a thread within the
authenticated company and caller's team. Keys are scoped **per team** (the
`Default` team keeps the legacy unscoped derivation; non-default teams derive
isolated IDs per team, so two different teams using the same key get separate
threads). Keys are trimmed, nonblank strings of at most 1024 UTF-8 bytes.
Concurrent calls within the same team resolve to one internal `threadId`;
callers do not need to store that ID. Normal write permissions still apply.

Options are `label`, `rulebook`, `refs`, `tags`, `serviceName`, and optional `role`. The stored
rulebook and its pinned version are loaded on resume. An omitted rulebook uses
the existing binding; a different supplied rulebook or version is rejected.
Label, refs, and tags are creation defaults and do not overwrite existing values.
Use `thread.addRefs()` to explicitly update business references.

A key-only call on a new key creates a free-form thread. Initialize rulebook-bound
sessions before workers or telemetry report activity; a free-form thread cannot
acquire a rulebook on resume. Completed, cancelled, closed, or failed threads
reject further writes and cannot be recreated under the same key.

`start()` remains available for creating unkeyed threads. `join()` still accepts
an internal ID or invitation. Ordinary business refs are not unique identities.
For OpenTelemetry spans, use the standalone `threadify-otel` collector binary
(`threadify otel install`) with `threadify.thread_key`.

## Core Concepts

### 1. **Connection**
One shared native gRPC connection (or gRPC-Web session in the browser) handles authentication, reports, subscriptions and trigger-only steps for a service.

### 2. **Thread**
A workflow execution instance. Can be rulebook-based (with validation rules) or free-form.

### 3. **Step**
An atomic unit of work within a thread. Steps have:
- **Name**: Identifies the step type
- **Context**: Business data associated with the step
- **Status**: `success`, `failed`, `error`
- **Idempotency**: Automatic deduplication based on name + context

### 4. **Rulebook**
Define rules in TypeScript with `@threadify/rules`. Attach the rulebook by name when creating a thread. Use `order_fulfillment:2` to pin version 2 explicitly. The following rule queues the [registered receipt step](#run-a-step-only-when-threadify-triggers-it).

```ts
import { rulebook, buildRule } from "@threadify/rules";

export default rulebook("order_fulfillment", [
  buildRule("Send a receipt for a successful payment", {
    on: "payment_processed",
    check(ctx) {
      if (ctx.step?.status !== "success") return;
      const orderId = ctx.thread.refs.order_id;
      if (!orderId) return ctx.violate("Missing order ID");
      ctx.triggerStep("send_receipt", { orderId });
    },
  }),
]);
```

### 5. **Joining Threads**
There are two ways to join an existing thread:

**Token-Based Join (Standard — Cross-Team & External Parties):**
- Standard way to invite another team in your workspace or an external partner onto a thread
- Uses a signed invitation token (JWT) created via `thread.inviteParty(...)` or Dashboard **Invite a team / party**
- Token encodes the thread ID, role, access level, and expiry
- Redeeming the token grants access and attaches the joining service's team to the thread

**Direct Join by ID (Same Team Only):**
- Allowed only for services in a team already on the thread
- Requires the `threadId` and your rulebook role (joins as `participant`)
- Calling `join(threadId, role)` from a different team rejects with an `Error` whose `code` is `'invite_required'` — use an invitation token instead

---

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

## Common Scenarios

### Track a Simple Workflow

```javascript
const connection = await Threadify.connect('https://threadify.example.com', 'your-api-key');
const thread = await connection.thread('order:ORD-123');

await thread.step('order_received', ctx => ctx.addContext({ orderId: 'ORD-123', total: 299.99 }));
await thread.step('inventory_checked', ctx => ctx.addContext({ inStock: true, warehouse: 'US-EAST' }));
await thread.step('payment_captured', ctx => ctx.addContext({ paymentId: 'ch_abc123', amount: 299.99 }));
```

### Link to External Systems

```javascript
const payment = await thread.step('process_payment', ctx => {
  ctx.addContext({ amount: 299.99, currency: 'USD' });
  return processPayment(orderId);
});
await thread.addRefs({ stripe_payment_id: payment.id, shopify_order_id: '12345' });
```

### Handle Failures Gracefully

```javascript
const result = await thread.step('payment_processed', async ctx => {
  const payment = await processPayment(orderId);
  ctx.addContext({ orderId });
  if (payment.declined) ctx.failed('Card declined');
  return payment;
});
```

### Work with Rulebooks (Predefined Workflows)

Rulebooks enforce workflow structure and validate your steps automatically.

```javascript
// Create an order with the latest version of its rulebook.
const thread = await connection.thread('order:ORD-123', {
  label: 'Order ORD-123', rulebook: 'order_fulfillment', serviceName: 'merchant',
  refs: { order_id: 'ORD-123' },
});

// Choose a specific rulebook version for a different order.
const thread2 = await connection.thread('order:ORD-124', {
  label: 'Order ORD-124', rulebook: 'order_fulfillment:2', serviceName: 'merchant',
  refs: { order_id: 'ORD-124' },
});

// Later requests load ORD-123's stored rulebook and pinned version.
const resumed = await connection.thread('order:ORD-123');

await thread.step('order_placed', ctx => {
  ctx.addContext({ order_id: 'ORD-123', product_id: 'PROD-456', quantity: '2' });
  ctx.waitFor();
});

const payment = await thread.step('payment_processed', ctx => {
  ctx.addContext({ payment_id: 'PAY-789', amount: '99.99' });
  ctx.waitFor();
  return ctx;
});
console.log(payment.result.validation);
```

### Join an Existing Thread

Use an invitation token to bring another team or an external party onto a thread. Direct `threadId` joins only work within the same team (`invite_required` across teams).

```javascript
// METHOD 1 (Standard): Token-Based Join (cross-team & external parties)
// Create an invitation token from the thread (or via Dashboard "Invite a team / party"):
const invitation = await ownerThread.inviteParty({
  role: 'logistics',
  accessLevel: Threadify.FOR_PARTICIPANT, // or FOR_EXTERNAL (default), FOR_OBSERVER
  expiresIn: '48h',
});

// The invited team or partner connects with its own API key and redeems the token:
const thread = await connection.join(invitation.token);

// METHOD 2 (Same Team Only): Direct Join by threadId
// Succeeds only when the caller belongs to a team already on the thread;
// fails with code: "invite_required" across teams.
const sameTeamThread = await connection.join('thread-uuid-123', 'logistics');

// Once joined, continue the workflow
await thread.step('shipment_created', ctx => {
  ctx.addContext({ trackingNumber: 'TRACK-456', carrier: 'FedEx' });
});
```

---

## Table of Contents

1. [Core Concepts](#core-concepts) - Connection, Thread, Step, Rulebook
2. [Common Scenarios](#common-scenarios) - Quick examples to get started
   - [Track a Simple Workflow](#track-a-simple-workflow)
   - [Link to External Systems](#link-to-external-systems)
   - [Handle Failures](#handle-failures-gracefully)
   - [Work with Rulebooks](#work-with-rulebooks-predefined-workflows)
   - [Join an Existing Thread](#join-an-existing-thread)
3. [Data Retrieval API](#data-retrieval-api)
   - [Connection Methods](#connection-methods)
   - [ArchivedThread Methods](#archivedthread-methods)
   - [ArchivedStep Methods](#archivedstep-methods)
4. [Real-Time Notifications](#real-time-notifications)
   - [Subscribing to Notifications](#subscribing-to-notifications)
   - [Notification Object](#notification-object)
   - [Subscription Patterns](#subscription-patterns)
   - [Flow Control & HPA Support](#flow-control--hpa-support)
5. [Support](#support)

---

## Data Retrieval API

Threadify lets you build business process graphs with context—track what happened, validate every step, and trigger context-aware actions.

This SDK provides a concise, modern GraphQL-based API for accessing all archived thread data, step history, and validations.

### Connection Methods

#### `connection.getThread(threadId)`

Get a thread by ID with access to all its data.

**Parameters:**
- `threadId` (string, required): Thread ID

**Returns:** `Promise<ArchivedThread>`

**Example:**
```javascript
const thread = await connection.getThread('thread-uuid-123');
// thread.id, thread.status, thread.rulebookName
```

---

#### `connection.getThreadsByRef(refs, options?)`

Find threads by external reference with optional server-side filtering.

**Parameters:**
- `refs`: Exactly one key/value pair, e.g. `{orderId: "ORDER-12345"}`. Empty or multiple refs are rejected.
- Filters below belong in the optional second argument.
- `status` (string, optional): Filter by status ("active", "completed", etc.)
- `startedAfter` (string, optional): ISO timestamp - only threads started after this time
- `startedBefore` (string, optional): ISO timestamp - only threads started before this time
- `limit` (number, optional): Maximum results (default: 50)
- `offset` (number, optional): Pagination offset (default: 0)

**Returns:** `Promise<Array<ArchivedThread>>`

**Example:**
```javascript
const threads = await connection.getThreadsByRef({ orderId: 'ORDER-12345' });
// With filters: status, time range, pagination
const filtered = await connection.getThreadsByRef({ 
  orderId: 'ORDER-12345'
}, {
  status: 'completed',
  startedAfter: '2026-01-01T00:00:00Z',
  limit: 10
});
```

---

### ArchivedThread Methods

#### `thread.steps(identifier?, options?)`

Call `steps` on the archive returned by `connection.getThread(threadId)`.
It returns an array of matching steps, which can be empty. Pass the step name
or `stepName:idempotencyKey` first and an optional status filter second.

```javascript
const allSteps = await thread.steps();
const payments = await thread.steps('payment_processed', { status: 'success' });
const [order] = await thread.steps('order_placed:order-123');
if (order) console.log(order.status);
```

---

#### `thread.validationResults(options)`

Get validation results for this thread.

**Parameters:**
- `options` (object, optional):
  - `limit` (number): Maximum results to return
  - `stepName` (string): Filter by step name
  - `validationType` (string): Filter by validation type

**Returns:** `Promise<Array<ValidationResult>>`

**Example:**
```javascript
const validations = await thread.validationResults({ limit: 10 });
// validations is an array of ValidationResult objects
```

---

#### `thread.getCompleteData(options)`

Get complete thread picture with all nested data in a **single GraphQL query**. This is the most efficient way to retrieve all thread data.

**Parameters:**
- `options` (object, optional):
  - `stepHistoryLimit` (number): Limit for step history per step (default: 50)
  - `validationLimit` (number): Limit for validation results (default: 10)
  - `stepName` (string): Filter steps by name
  - `idempotencyKey` (string): Filter steps by idempotency key

The response contains thread metadata, `steps` with nested `history` arrays, and `validationResults`. Read these arrays directly.

```javascript
const { steps, validationResults } = await thread.getCompleteData({
  stepHistoryLimit: 50,
  validationLimit: 10,
});
for (const step of steps) {
  console.log(step.stepName, step.status, step.history);
}
console.log(validationResults);
```

---

### ArchivedStep Methods

#### `step.history(options)`

Get execution history for this step.

**Parameters:**
- `options` (object, optional):
  - `limit` (number): Maximum records (default: 100)
  - `offset` (number): Pagination offset (default: 0)
  - `startAt` (string): ISO timestamp to filter from
  - `endAt` (string): ISO timestamp to filter to
  - `activityType` (string): Filter by activity type
  - `actor` (string): Filter by actor

**Returns:** `Promise<Array<StepHistory>>`

**Example:**
```javascript
const [step] = await thread.steps('order_placed');
if (step) {
  const history = await step.history({ limit: 100 });
  const filtered = await step.history({
    limit: 10, activityType: 'step_recorded', startAt: '2026-01-01T00:00:00Z',
  });
  console.log(history, filtered);
}
```

---

## Data Retrieval Examples

### Example: Complete Thread Audit Trail

```javascript
import { Threadify } from '@threadify/sdk';

const connection = await Threadify.connect('https://threadify.example.com', 'api-key', 'audit-service');

// Get complete thread picture in one query
const thread = await connection.getThread('thread-uuid');
const completeData = await thread.getCompleteData({
  stepHistoryLimit: 100,
  validationLimit: 50
});

// Generate audit report
console.log('=== Thread Audit Report ===');
console.log(`Thread ID: ${completeData.id}`);
console.log(`Rulebook: ${completeData.rulebookName} v${completeData.rulebookVersion}`);
console.log(`Status: ${completeData.status}`);
console.log(`Duration: ${new Date(completeData.completedAt) - new Date(completeData.startedAt)}ms`);

console.log('\n=== Steps ===');
completeData.steps.forEach(step => {
  console.log(`\n${step.stepName}:${step.idempotencyKey}`);
  console.log(`  Status: ${step.status}`);
  console.log(`  Retries: ${step.retryCount}`);
  console.log(`  History:`);
  step.history.forEach(h => {
    console.log(`    ${h.timestamp}: ${h.status} (${h.duration}ms)`);
  });
});

console.log('\n=== Validations ===');
completeData.validationResults.forEach(val => {
  if (val.hasCriticalViolation) {
    console.log(`❌ ${val.stepName}: ${val.criticalCount} critical issues`);
  }
});
```

### Example: Find Threads by Reference

```javascript
// Find all threads for a specific order
const threads = await connection.getThreadsByRef({
  orderId: 'ORDER-12345'
});

console.log(`Found ${threads.length} threads for order ORDER-12345`);

for (const thread of threads) {
  const data = await thread.getCompleteData();
  console.log(`Thread ${data.id}: ${data.status}`);
  console.log(`  Steps: ${data.steps.length}`);
  console.log(`  Started: ${data.startedAt}`);
}
```

### Example: Step-Level Analysis

```javascript
const thread = await connection.getThread('thread-uuid');
const [step] = await thread.steps('payment_processing');

// Get detailed history
const history = step ? await step.history({ limit: 50 }) : [];

console.log(`Payment Processing - ${history.length} attempts`);

const failures = history.filter(h => h.status === 'failed');
console.log(`Failed attempts: ${failures.length}`);

failures.forEach(f => {
  console.log(`  ${f.timestamp}: ${f.error}`);
});
```

---

## Real-Time Notifications

Threadify provides a push-based notification system for real-time validation alerts. Notifications are delivered over a native gRPC server stream with unary acknowledgements, automatic deduplication, and flow control.

### Connecting with Notifications

Notifications are enabled automatically when you connect. Use the `maxInFlight` option to control flow (default: 10, max: 100).

---

### Subscribing to Notifications

Use `connection.subscribe(event, stepName, handler)` for step and rule events.
A handler receives a notification and acknowledges it after processing.
To queue service work with retries, [register a trigger-only step](#run-a-step-only-when-threadify-triggers-it).

```javascript
connection.subscribe('rule.violated', 'order_placed', async notification => {
  await logToDatabase(notification);
  notification.ack();
});
```

### Notification Object

Read `notificationId`, `threadId`, `stepId`, `stepName`, `rulebookName` and `ownerId`
to identify the event. `stepStatus` describes the operation and `status` describes
its evaluation. A violation can include `violationType`, `severity`, `message`
and `details`. `timestamp` is a JavaScript `Date`.

### Notification Methods

Call `notification.ack()` once processing succeeds. Use `notificationId` to
deduplicate redeliveries if a worker disconnects before acknowledging.

### Subscription Patterns

```javascript
const logEvent = notification => {
  console.log(notification.threadId, notification.status);
  notification.ack();
};

connection.subscribe('rule.violated', 'product_delivery@order_placed', logEvent);
connection.subscribe('step.success', 'order_placed', logEvent);
connection.subscribe('step.failed', 'order_placed', logEvent);
connection.subscribe('thread.completed', logEvent);
```

### Flow Control & HPA Support

Set `maxInFlight` on the shared connection to limit unacknowledged deliveries.
See [subscriptions and acknowledgement](https://docs.threadify.dev/core-concepts/notifications/subscribing)
for event filters and retry behavior.

## OpenTelemetry

OpenTelemetry ingestion is handled by the standalone [`threadify-otel`](https://docs.threadify.dev/opentelemetry) collector binary (`threadify otel install`) rather than an in-SDK exporter. Set `threadify.step_name` and optional `threadify.thread_key` attributes on spans using your standard OpenTelemetry SDK and point your OTLP exporter at `threadify-otel`.

---

## Support

For issues, questions, or contributions:
- GitHub: [ThreadifyDev/node-sdk](https://github.com/ThreadifyDev/node-sdk)
- Documentation: [docs.threadify.dev](https://docs.threadify.dev)

---
