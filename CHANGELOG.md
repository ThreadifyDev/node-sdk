# Changelog

All notable changes to the Threadify SDK will be documented in this file.

## [0.10.0] - 2026-12-19

### Added

- Added `connection.getProfile(slug, refValue, options)`, `connection.getProfileSection(slug, refValue, section, options)`, and `connection.listProfileEntities(slug, options)` (and matching `DataRetriever` methods and TypeScript types) for reading sectioned Entity Profile data and incremental ETL exports over `/v1/profiles`.

## [0.9.0] - 2026-12-18

### Changed (breaking)

- Replaced `step(..., { triggerOnly: true })` with `triggeredStep(name, { run, version, timeout, ... })` for Engine-triggered worker steps registered via `Threadify.connect(..., { steps })`.

## [0.8.0] - 2026-12-16

### Changed (breaking)

- Removed the legacy WebSocket transport, `ws` dependency, automatic fallback, and `transport` option; native Node HTTP/2 gRPC (`@threadify/sdk`) and browser binary gRPC-Web (`@threadify/sdk/browser`) are now the sole transports.

## [0.7.0]

### Callback steps (breaking)

- Register trigger-only steps with `step(name, fn, { triggerOnly: true })` and `steps`. Queue a run from a rulebook with `ctx.triggerStep(name, input)`.
- Use `thread.step(name, fn)` or `connection.step(keyOrId, name, fn)`. The SDK
  returns the callback value and sends one final report, including any nested
  `ctx.step()` calls. A thrown error is reported and rethrown.
- Removed the step builder and `connection.record()`. Use `ctx.success()`,
  `ctx.failed()` and `ctx.error()` to set a local outcome. Use `ctx.waitFor()`
  for validation and read `ctx.result` after awaiting the step.

### Added
- Native Node HTTP/2 gRPC (`@threadify/sdk`) and browser binary gRPC-Web
  (`@threadify/sdk/browser`) are now the sole transports, using generated codecs
  from the shared `threadify.v1.ThreadifyService` contract. Existing SDK
  methods, scoped browser grants and GraphQL reads are preserved. Native
  notifications use a server stream; acknowledgements and browser operations use
  unary RPCs, and deadlines and cancellation reach the Engine. WebSocket
  transport, the `ws` dependency, automatic fallback, and the `transport` option
  have been removed.
- Browser sessions now support keyed `connection.step(threadKey, stepName, fn)`
  when the browser capability grant allows `startThread`, `recordThreadEvent`,
  and the exact `threadKey`.
- `connection.close({ timeout })` drains active step callbacks and triggered-step
  runs in addition to in-flight requests.

### Changed (breaking)
- "Contract" is now "rulebook" everywhere, with no aliases. Requires an Engine
  with the same rename.
  - The `contract` thread option (on `thread()` and `ctx.thread()`
    defaults) is now `rulebook`.
  - `contractId`, `contractName` and `contractVersion` on threads,
    notifications and query results are now `rulebookId`, `rulebookName` and
    `rulebookVersion`.
  - `getContractId()` is now `getRulebookId()`.
- `thread.can(stepName, { context, invocationId, timeout, signal })` now asks
  permission before a side effect. It runs the rulebook's `before` rules with
  `context` and, when allowed, reserves the step for this invocation until it's
  reported or `grant.cancel()` is called. This is what `thread.waitFor(stepName)`
  used to do. The old read-only `can({ action | goal })` is gone.
- `thread.waitFor(stepName, { stepId, timeout, signal })` now looks back: it
  resolves once the latest report of the step (or the exact `stepId` event)
  succeeded and every rule on it passed. It throws
  `THREADIFY_VALIDATION_VIOLATED`, the new `THREADIFY_STEP_FAILED`, or
  `THREADIFY_VALIDATION_UNAVAILABLE` otherwise.

### Removed
- In-SDK OpenTelemetry exporter (`OtelSpanExporter`), `mark()`, and
  `MarkSpanOptions`/`MarkableSpan` browser type exports (moved to standalone
  `threadify-otel`).
- `RecordOptions`, `RecordThreadOptions`, and `RecordResult` types.
- `thread.captureAction()` and `capture.capture()`. Browser steps are declared
  in code: call `thread.step(name, fn)` or mark the element with
  `data-threadify-step`.
- Auto capture of unmarked elements, the `steps` option and the `include` list
  on `autoCapture()` / `capture.scope()`, and `data-threadify-action`. Auto
  capture now only records elements marked with `data-threadify-step`;
  `scope(root, { thread })` still binds a component to its own thread.
- `recordBrowserAction` in browser grants.
- `thread.should()`, `thread.next()` and `thread.waitForValidation()`. Use
  `thread.waitFor(stepName, { stepId })` in place of `waitForValidation`.
- The `step_candidate` classification from `captureAction()`; the Engine never
  produced it.
- The `examples/browser-live` sample.

### Fixed
- `ArchivedStep.subSteps()` now passes `$threadId: ID!` to match the Engine GraphQL schema.

Needs an Engine that supports the `can` action and looking-back `waitFor`.

## [0.6.0] - 2026-12-05

### Added
- `connection.record(threadKey, stepName, options?)` creates or resumes the
  thread and records the step in one message. Use it when nothing else needs
  the thread handle: a process that closes or exits mid-report can no longer
  leave a thread with no step. Options: `status`, `context`, `message`,
  `idempotencyKey`, `serviceName`, `thread` (`label`, `contract`, `role`,
  `refs`, `tags`), `waitFor`, `timeout`, `signal`. Needs an Engine that accepts
  `threadKey` on `recordThreadEvent`; older Engines get a clear error. Not
  available in browser sessions.
- Team-scoped thread joining and OpenTelemetry correlation: `connection.join()`
  accepts signed invite tokens (`token` / `{ token }`) as the standard way to
  join threads across teams and surfaces `invite_required` errors when a plain
  `threadId` belongs to another team. `OtelSpanExporter` supports
  `threadify.thread_token` for cross-team span joins, rejects conflicting
  `threadify.thread_token` and `threadify.thread_id`, and never auto-completes
  threads joined by explicit token or ID.

### Fixed
- `close()` waits for requests already sent (for example a `thread()` call and
  the step that follows it) before closing, up to `close({ timeout })`
  milliseconds (default 5000). Previously a close during `thread()` could drop
  the step that came next.
- `close()` no longer hangs when the Engine never acknowledges the close.
- `connection.join()` now correlates responses by `requestId` so concurrent
  joins and unrelated error frames cannot interfere.

## [0.5.0] - 2026-12-04

### Breaking changes
- The Engine URL is now the required first argument:
  `Threadify.connect(engineUrl, apiKey, serviceName?, options?)` and
  `ThreadifyBrowser.connect(engineUrl, { getAccessToken, ... })`.
  `Threadify.create()` requires `engineUrl`. There is no default hosted Engine
  any more; the SDK derives the WebSocket and GraphQL paths from the URL.
- Remove the `engineUrl`, `url`, `wsUrl` and `graphqlUrl` connect options
  (`wsUrl` from the browser entry too). Passing them throws. In the browser,
  `graphqlUrl` remains: it is your same-origin proxy for archived reads.
- Remove the private context flag: `addContext(data, true)` now throws.
  Threadify has no private context; values are stored as normal context, and
  the duplicate `private_<key>` field is no longer sent.

### Added
- `subscribe()` and `unsubscribe()` accept the rulebook spelling of thread
  events: `$thread.completed`, `$thread.cancelled` and `$thread.*` work the
  same as `thread.completed`, `thread.cancelled` and `thread.*`.

### Fixed
- TypeScript declarations now match the runtime: `ThreadInstance.cancel()`,
  `Connection.getValidationResults()`, two-argument `subscribe()`, async
  `close()`, `maxInFlight`, map-form exporter `refs`, `Notification.ack()` and
  its fields, and `step(name, serviceName)`. Removed `ThreadInstance.close()`,
  `on()`, `off()` and `getMetadata()`, which never existed at runtime.
- Removed incorrect deprecation notices from `cancel()` and `complete()`.

## [0.4.0] - 2026-10-04

### Added
- Browser entry point `@threadify/sdk/browser` with native WebSocket transport,
  short-lived scoped grants, and automatic grant renewal.
- Opt-in browser action capture with component include lists, explicit step
  mappings, declared context, and manual `captureAction()`.
- Contract decision queries `can()`, `should()`, and `next()` with typed results.
- Browser sample application and TypeScript declarations.

### Compatibility
- Engine-managed input mappings apply to auto-captured browser actions and
  OTel spans. Direct SDK events continue through normal contract validation.

## [0.3.0] - 2026-09-23

### Added
- Add `connection.thread(threadKey, { refs, label, contract, tags, serviceName }?)`
  to atomically create or resume a thread without storing its internal ID.

### Changed
- Resume with the stored contract and pinned version; reject conflicting
  contracts and writes to terminal threads.
- Use `threadify.thread_key` throughout SDK exporters and OTLP ingestion.
  The previous external-reference correlation attribute has been removed.
- Defer export completion until the batch's spans have been recorded. Terminal
  threads reject late spans. Deploy the matching Engine and SDK updates together.

## [0.2.0] - 2026-09-15

### Added
- Connect with one Engine URL, including reverse-proxy path prefixes.
- Query threads with reference maps through `getThreadsByRef`.
- Wait for contract permission and exact-event validation, with cancellation and recovery identifiers.
- Surface structured licensing and connection errors.

### Release automation
- Validate the packed ESM and CommonJS entry points before publishing.
- Publish the tested tarball to npm through GitHub Actions OIDC with provenance.

## [0.1.5] - 2026-02-04

### Added
- **CommonJS Support**: SDK now supports both ES Modules (ESM) and CommonJS (CJS)
  - Dual package exports in `package.json`
  - Automatic build script to generate CommonJS files
  - `dist/` folder with `.cjs` files for CommonJS users
  - Full backward compatibility with existing ESM code

### Changed
- Updated `package.json` with dual exports:
  - `"main": "dist/index.cjs"` - CommonJS entry point
  - `"module": "src/index.js"` - ES Module entry point
  - `"exports"` field for modern bundlers
- Added build script (`scripts/build-cjs.js`) to convert ESM to CJS
- Updated `prepublishOnly` script to build CJS files before publishing

### Documentation
- Added CommonJS usage examples in README
- Created `examples/commonjs-example.js` with full working example
- Added module support section explaining both ESM and CJS usage
- Updated Quick Start section with both ESM and CommonJS examples

### Files Added
- `scripts/build-cjs.js` - Build script for CommonJS conversion
- `examples/commonjs-example.js` - Complete CommonJS usage example
- `CHANGELOG.md` - This file

### Migration Guide
No breaking changes. Existing ESM code continues to work as before.

**For CommonJS users:**
```javascript
// Before (not supported)
const Threadify = require('@threadify/sdk'); // ❌ Error

// After (now supported)
const { Threadify } = require('@threadify/sdk'); // ✅ Works!
```

## [0.1.4] - 2026-02-04

### Changed
- Minor version bump

## [0.1.3] - Previous releases

See git history for earlier changes.
