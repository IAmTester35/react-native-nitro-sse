# Changelog

## 4.0.0

### Breaking Changes

- **Client creation**: Pass options directly to `createNitroSse(options)`; `setup()` and `NitroSseStateError` are removed. The old second argument of `setup()` is now the `onBatch` option. To change the URL or options, call `dispose()` and create a new client.
- **`isConnected` removed**: Removed from `useNitroSse`, `SseClient`, and the native module. Derive connection status from `state` instead.
- **Headers**: `setHeaders()` replaces `updateHeaders()` and replaces the full static header set instead of merging. In `useNitroSse`, removing a key from `headers` (or passing `undefined`) no longer recreates the client or reconnects.
- **`autoParseJSON`**: Always parses payloads with `JSON.parse` on the JS thread across iOS, Android, and Web. `parsedData` defaults to `unknown`, supports any JSON root value (objects, arrays, primitives), and behaves identically on all platforms.
- **Event types**: `SseEvent` is now a discriminated union on `type`, and events only include fields for their own type on every platform (no extra `undefined` keys on native). `message` events no longer include `statusCode`, and `error` events only include `statusCode` when an HTTP response was received (removing `-1` and iOS transport codes). Use `reason` instead of `statusCode === -1`—do not replace it with `statusCode === undefined`, which also matches network errors and timeouts (see README "Event types"). The `close` event is now `{ type: 'close' }`.
- **Mock streaming removed**: Removed the `mock` option, `injectMockEvent()`, `SseMockConfig`, `SseMockEvent`, and `SseMockMode`. Passing `mock` throws `NitroSseValidationError`. Use a local SSE server instead (see README "Local test server").
- **Named events**: `event: <name>` messages now go only to `<name>` listeners / `events[name]`, matching WHATWG `EventSource`. `message` listeners and `onMessage` receive only unnamed events and `event: message`. In dev mode, unhandled event names log a warning once per name unless `onBatch` is set.
- **Lifecycle listeners**: `open`, `error`, `close`, `heartbeat`, and `state` listeners (and their hook callbacks) no longer receive server events with those names. Those server events go to `message` listeners on the client and `events[name]` in the hook.
- **Heartbeats**: `heartbeat` events are sent to JS only when a `heartbeat` listener or `onHeartbeat` is registered (including for `onBatch`).
- **`stale` state removed**: Timeouts transition directly to `reconnecting`. Check `event.reason` (`'read_timeout'`, `'connect_timeout'`, etc.) instead.
- **Reconnect backoff**: Backoff and `maxReconnectAttempts` now reset only after a session receives a message or stays open for `minStableConnectionMs` (default `10000`). Servers that open and close immediately are backed off using the server's `retry:` delay as the base (capped by `maxRetryIntervalMs`). Set `minStableConnectionMs: 0` for 3.x behavior.
- **Redirects (iOS/Android)**: Unfollowed 3xx responses (such as `304`) now end in `failed` (`reason: 'invalid_response'`), matching Web instead of reconnecting forever.
- **Auth limit (Web)**: Exhausting `maxAuthRetries` via `onBeforeRequest` failures now emits a single `error` event with `reason: 'auth_limit'`, matching iOS and Android.
- **Unnamed events & IDs**: On iOS, unnamed events now use `event: undefined` (was `'message'`) and missing IDs use `id: undefined` (was `''`). Across all three platforms, events without an `id:` field carry the last seen ID, including across reconnects.
- **`getStats()` after `dispose()`**: `getStats()` on a disposed client now throws `NitroSseDisposedError` instead of returning zeroed metrics. `useNitroSse().getStats()` still returns `undefined`.
- **Exports**: Removed internal exports (`NitroSseClient`, `FetchSseDriver`, `validateConfig`, `sanitizeHeaders`, `warnInsecureCredentials`, `safeSerializeConfig`).
- **Android minimum**: Requires API level 24 (Android 7.0). The fallback network monitor for API 23 is removed, so apps with `minSdkVersion` 23 must raise it.
- **`reconnecting` events**: A `reconnecting` state event (and `onStateChange`) is now sent for every scheduled retry, not only when the state changes.
- **`addEventListener()` return type**: Returns a function that removes the listener. Only custom implementations or typed mocks of `SseClient` need to change.
- **Peer dependency**: Now requires `react-native-nitro-modules >= 0.37.2`.

### Features

- Added `reason` to `error` events, `reconnecting`/`failed` state events, the `useNitroSse` return value, and the second argument of `onStateChange`. `useNitroSse` reports client creation failures as `failed` with `reason: 'invalid_config'`.
- Added the `minStableConnectionMs` option.
- `onBeforeRequest` receives a context with `attempt` and `lastStatusCode`, so it can replace a cached token that the server refused with `401`.
- Added `retryDelayMs` and `attempt` to the `reconnecting` state events of scheduled retries and to the `useNitroSse` return value, for reconnect countdowns.
- `addEventListener()` returns a function that removes the listener.
- Added the `react-native-nitro-sse/web` entry, for tests that run the Web client in React Native's Jest preset with a mocked `fetch`.
- Added the `credentials` option (Web), so cookies can be sent to another origin.

### Fixed

- Removed the `engines` field from `package.json` so installs are not blocked on unsupported Node versions.
- **Listener re-entrancy (Web)**: Listeners can safely call `start()`, `restart()`, or `stop()`, matching iOS and Android, and `getState()` inside an `error` listener reflects `reconnecting` or `failed`.
- **Listener re-entrancy (Android)**: `start()`, `restart()`, and `stop()` called from an `error` listener are no longer ignored or undone by the failure being reported, and `getState()` there already reflects `reconnecting` or `failed`.
- **Skipped events on resume (Android)**: Calling `restart()` or `stop()`, going to background, or losing the network while events were waiting for delivery dropped them but still sent a `Last-Event-ID` past them, so the server never resent them. The ID now advances only as events are delivered.
- **`stop()` undone by a resume (Android)**: `stop()` called just as the network or the app's foreground state changed could be ignored, so the stream reconnected on its own.
- **POST `Content-Type` (iOS)**: A POST `body` without a `Content-Type` header is now sent as `application/json`, matching Android and Web, instead of `application/x-www-form-urlencoded`. If your server relies on the old type, set the header yourself.
- **`body` with GET (iOS)**: The `body` is now ignored for GET requests, matching Android and Web. The request used to fail before it was sent and was retried as a network error.
- **Overlapping connection attempts (Android)**: `start()` right before a restart caused by a network change could leave the new connection open but ignored, with the state stuck at `reconnecting`.
- **Stale `reason` after `restart()`**: Calling `restart()` while `reconnecting` now emits a `reconnecting` state event without a `reason`. `useNitroSse` kept showing the reason of the earlier failure when `restart()` was called from `onError` or on the returned `client`.
- **`connectionTimeoutMs: 0`**: `0` (no limit) no longer makes every `onBeforeRequest` time out at once.
- **Very long timeouts**: `connectionTimeoutMs`, `readTimeoutMs`, `batchingIntervalMs`, and `maxRetryIntervalMs` are limited to 2,147,483,647 ms (about 24.8 days). Longer values fired at once on Web, so the stream reconnected in a loop.
- **Event IDs outside ASCII**: `Last-Event-ID` is now sent as UTF-8, as WHATWG requires. An ID such as `msg-→` used to stop reconnecting on Android, was cut off on iOS, and could not be sent on Web. Line breaks and NUL are removed from IDs passed to `setLastProcessedId()`.
- **Text starting with a combining mark (iOS)**: Events such as `data:ี` (common when streaming Thai or Hindi text token by token) were dropped, or delivered with an extra leading space.
- **Case-insensitive headers**: Header names are matched case-insensitively on Web, iOS, and Android. Headers from `onBeforeRequest` replace matching static headers regardless of casing, and lowercase `accept`/`cache-control` headers override Web defaults instead of appending.
- **Invalid request headers (Web)**: Headers rejected by `fetch()` (such as non-Latin-1 values) now fail with `reason: 'invalid_config'` instead of retrying forever as network errors, matching Android.
- **Event names with whitespace**: Surrounding whitespace is trimmed when matching listeners (e.g. `event: price ` matches `price`, and whitespace-only names are treated as unnamed).
- **`useNitroSse` headers**: Headers set via `setHeaders()` persist across client recreations until the `headers` option changes. If client creation fails due to invalid `headers`, the hook retries automatically once `headers` change. `setHeaders()` works the same way before a client exists: it was ignored with a warning.
- **`getStats()` parity**: `disconnectReason` is `'server_error'` for every HTTP response that is not a valid stream (Web reported `'timeout'` for HTTP `408`; iOS and Android reported `'network_error'` for other 2xx and unfollowed 3xx). Errors the client raises itself (`invalid_config`, `interceptor_error`, `auth_limit` from `onBeforeRequest`, `max_reconnect_attempts`) now set `lastErrorTime` on iOS and Android too, set `lastErrorCode` to their `reason` on every platform, and leave `disconnectReason` unchanged.
- **Memory while JS is busy (iOS/Android)**: Events waiting for a blocked JS thread no longer pile up without limit. Reading from the network pauses at about 16 MB of waiting events and resumes as JS catches up; no event is dropped. `maxBufferSize` alone did not prevent this, because it only flushes to JS sooner.
- **Large bursts (Android)**: Delivery no longer slows down as unprocessed events pile up, such as when a server replays a long history. Queuing an event used to cost more the longer the queue was; events that arrive together now share one task.
- **Negative `maxReconnectAttempts`**: A negative value other than `-1` is now treated as `-1` (infinite) on every platform. Android used to truncate values between `-1` and `0` to `0` (no reconnects).
- **`start()` while reconnecting (iOS/Web)**: Retrying immediately now cancels a reconnect attempt that is already in flight instead of leaving its connection open.
- **Strict ESM & Web bundling**: Built entry files work with strict ESM (Webpack 5 `fullySpecified`), importing the package in Node (such as for server-side rendering) loads the Web entry, and `index.web.js` no longer imports `react-native` or `react-native-nitro-modules`—even when using `useNitroSse` alone.

### Documentation

- Documented why HTTP `403` is retried when `onBeforeRequest` is configured.

## 3.3.1

### Fixed

- **Last-Event-ID**: `setup()` now starts a fresh session — the previous id is no longer sent, and a `Last-Event-ID` header in the new config is applied. `start()`, `stop()`, `restart()`, and reconnects keep the current id. To rotate tokens without losing the resume position, use `updateHeaders()` / `onBeforeRequest`.
- **Auth Retry (iOS/Android)**: `restart()` now resets the `maxAuthRetries` counter, matching `start()` and Web.
- **Reconnect Delay Cap (iOS/Android)**: The server's `retry:` field is now capped by `maxRetryIntervalMs` after a clean close, matching Web.
- **Hook State**: A server `event: state` no longer resets `useNitroSse`'s `state` to `idle` or calls `onStateChange`. It is still delivered to `onMessage` and `events.state`.

### Documentation

- Documented connection recovery, `maxAuthRetries`, `readTimeoutMs`, Last-Event-ID, named-event dispatch, and differences from WHATWG EventSource.

## 3.3.0

### Performance

- Reduced memory allocations during event parsing across iOS, Android, and TypeScript.

### Fixed

- **Error Body (#61)**: Preserved HTTP error response bodies (up to 8192 UTF-8 bytes) in `event.data` for all `statusCode >= 400` responses across iOS, Android, and Web (including retries), streamed with timeout partial-body preservation on Web, included a bounded 256-character preview in `event.message` for 4xx/5xx responses, and omitted raw `event.data` from `__DEV__` unhandled-error warnings.
- **Android**: Prevented memory leaks in `SseNetworkMetricsTracker`, `SseLifecycleManager`, and `SseNetworkMonitor`.
- **Parser**: Discarded incomplete events on stream EOF per WHATWG spec (streams missing a trailing blank line will no longer emit the final partial event), and fixed UTF-8 BOM and multiline data handling in TypeScript.
- **Network**: Added a 1s debounce on network interface changes (WiFi ↔ Cellular) to avoid reconnect thrashing, and enforced a `1000ms` floor on server `Retry-After` / SSE `retry:` intervals.
- **Buffer**: Clamped `maxBufferSize` at 10,000 events across all platforms to prevent out-of-memory crashes under JS backpressure.
- **DevTools**: Limited Android inspected request bodies to 64 KB and skipped streaming bodies.

### Dependencies

- Upgraded `react-native-nitro-modules` and `nitrogen` to 0.37.2.

## 3.2.0 (2026-10-20)

### Features

- **Web Support**: Added web platform support.

### Fixes & Improvements

- **Status Code Decoupling (Android)**: Prevented transport timeouts after HTTP 200 from falsely reporting `statusCode: 200`.
- **POST Requests**: Preserved custom `Content-Type` headers across all platforms.

## 3.2.0-beta.1 (2026-10-07)

### Features

- **Web Support**: Added web platform support.

## 3.1.0 (2026-10-06)

### Features

- **Native SSE Parser**: Replaced external libraries (`LDSwiftEventSource`, `okhttp-eventsource`) with built-in WHATWG streaming parsers on iOS and Android.
- **Detailed Metrics**: Added 25 connection and stream metrics to `getStats()` (throughput, latency, buffer, and reconnect diagnostics).
- **Web-Ready Architecture**: Decoupled transport layer via `SseDriver` interface in preparation for web platform support.

### Fixes & Improvements

- **WHATWG Compliance**: Cross-platform support for CR/LF/CRLF, UTF-8 BOM, multi-line data, retry intervals, and EOF dispatch.
- **Safety & Stability**: Added OOM limits for line/payload/error sizes, immediate socket teardown on `stop()`, and leak-free request tracking.

## 3.0.0 (2026-09-11)

**### Breaking Changes**

- **Native Spec (`HybridNitroSse.setup`)**: Moved `onBeforeRequest` out of `SseConfig` into the 3rd `setup()` argument. `SseConfig` is now a pure POD struct, preventing closure retain cycles and iOS memory leaks.

**### Features**

- **TypeScript API**: Added `SseClientOptions` extending `SseConfig` with `onBeforeRequest`, preserving full JS/React backward compatibility.

**### Fixes & Improvements**

- **Lifecycle & Memory**: Made `dispose()` idempotent and reentrant-safe on iOS/Android, immediately releasing closures, config, and timers.
- **Destroyed Dispatcher**: Fully disposes the client when `"Dispatcher has already been destroyed"` occurs during interception or event flushing.
- **Threading**: Optimized `restart()` and `stop()` to run inline on the dispatcher thread, avoiding redundant queue dispatch.
- **Transparent Gzip (Android)**: Switched to an OkHttp application interceptor for transparent Gzip decompression while preserving SSE comments and heartbeats.
- **Header Scoping**: Scoped `onBeforeRequest` dynamic headers to the current connection attempt, preventing base `config.headers` mutation across reconnects.
- **Security Warning**: Added a dev-time warning for sensitive headers (`Authorization`, `Cookie`, `X-Api-Key`) sent over unencrypted HTTP, excluding loopback and Android emulator hosts `10.0.2.2`/`10.0.3.3`.
- **DevTools Tracing**: Extracted `InspectorNetworkInterceptor` to capture raw wire headers and status independently of stream decoding.
- **Network Monitor**: Encapsulated network state in `SseNetworkMonitor` to avoid false reconnects during startup.
- **Close Events**: Fixed native `addEventListener('close')` and `onClose` not firing when the connection reaches `closed`.
- **Auth Retry Limit**: Fixed an off-by-one error causing `maxAuthRetries` to stop reconnection one attempt early.
- **React Hook (`useNitroSse`)**: Recreates the client when `headers` becomes `undefined` or keys are removed, clearing stale native headers.
- **Custom Event Safety**: Guarded custom event dispatch against prototype properties such as `__proto__` and `constructor`.

## 3.0.0-beta.1 (2026-09-08)

### Breaking Changes

- **Errors**: Calling `start()` or `restart()` before `setup()` now throws `NitroSseStateError`.
- **Headers**: Calling `setup()` clears previous headers; headers from earlier calls or `updateHeaders()` are no longer preserved.

### Features

- **Errors**: Introduced structured error classes (`NitroSseError`, `NitroSseValidationError`, `NitroSseStateError`, `NitroSseDisposedError`, `NitroSseModuleNotFoundError`).
- **React Hook**: Added `useNitroSse` hook with `isReady` property and lifecycle management.
- **Client**: Added `dispose()`, `removeAllEventListeners(type?)`, and `maxAuthRetries` configuration.
- **Android**: Added SSE comment text extraction to heartbeat events with Gzip stream support.

### Fixes

- **Headers**: Fixed duplicate `Last-Event-ID` on iOS and prevented static headers from overriding reconnect IDs.
- **Reconnection**: Stopped reconnection on non-retryable 4xx errors (404, 405, 410, 422).
- **Reconnection**: Added exponential backoff fallback for HTTP 429 responses without a `Retry-After` header.
- **iOS**: Fixed duplicate error and close events.
- **iOS**: Handled offline foreground transitions by delegating reconnect to network monitor.
- **Native**: Fixed crashes on invalid URLs by validating URL schemes on iOS and catching OkHttp exceptions on Android.
- **Core**: Bound iOS `idleTimeout` to `readTimeout` and moved Android event buffer processing off the UI thread.
- **Headers**: Stripped CRLF and null characters from headers.
- **Comments**: Normalized SSE comments by stripping single leading space per WHATWG specification across iOS and Android.

### Improvements

- **Reconnection**: Calling `start()` while in `reconnecting` state immediately triggers a retry and resets backoff.
- **State**: Immediately flushes `state` transition events to prevent UI and React hook desynchronization.
- **Headers**: `updateHeaders()` now merges new headers into existing ones instead of replacing them.
- **Validation**: Added runtime configuration and argument validation for URLs, protocols, methods, and numeric boundaries.
- **React Hook**: Dynamic header updates in `useNitroSse` now apply without reconnecting the socket.
- **Dependencies**: Upgraded `react-native-nitro-modules` and `nitrogen` to 0.37.1.
- **Android**: Enabled OkHttp `retryOnConnectionFailure` and cached DevTools inspector reflection lookups.

---

<details>
<summary><b>v2.4.x (August 2026)</b></summary>

### 2.4.2 (2026-08-14)

#### Fixes

- **iOS**: Removed `timeoutIntervalForResource` constraint causing `URLSession` to abort SSE streams.
- **iOS**: Guarded auto-reconnect with incremented attempt versions to eliminate duplicate reconnect storms from `.shutdown`.
- **iOS**: Fixed initial `NWPathMonitor` status check falsely triggering an immediate stream restart.
- **iOS**: Added exponential backoff fallback on HTTP 429 rate limit instead of terminating the stream.
- **Android**: Added `Accept-Encoding: identity` to prevent raw Gzip byte scanning in heartbeat interceptor.
- **Android**: Guarded heartbeat events by active request ID to prevent keep-alive leaks from closed sockets.
- **Core**: Hardened reconnect versioning across Android and iOS to discard delayed callbacks from previous cycles.

#### Improvements

- **TypeScript**: Refactored mock streaming engine into modular `SseDriver` strategies (`NativeDriver`, `MockReplaceDriver`, `MockInjectDriver`) and added support for the optional `state` property in `SseMockEvent`.
- Cleaned up dead code, unused imports, and deduplicated logic across TypeScript, iOS, and Android.
- Fixed source entrypoint and cleaned up published files in `package.json`.

### 2.4.1 (2026-08-13)

#### Fixes

- **iOS**: Prevented duplicate reconnect loops by making Nitro SSE the sole retry owner while forwarding LDSwiftEventSource failures through the existing reconnect strategy.

### 2.4.0 (2026-08-12)

#### Features

- **Connection State Machine & API**: Introduced `SseState` (`idle`, `connecting`, `open`, `stale`, `reconnecting`, `paused`, `closed`, `failed`), `getState()`, and `'state'` event emitter.
- **Mock State Transitions**: Added dynamic `SseState` lifecycle events and status tracking to JS mock engine (`replace` mode).

#### Improvements

- **Native Config Hardening**: Added fallback defaults for invalid (`NaN`, infinity, negative) config parameters across iOS and Android.
- **Network Monitor Safety**: Added generation tracking to `SseNetworkMonitor` on iOS/Android to discard stale callbacks on restart/teardown.
- **Architecture Refactoring**: Modularized native core (`NitroSse.swift` / `NitroSse.kt`) into dedicated components (Buffer, Reconnect, Network, Lifecycle).
- **Testing & Example**: Expanded JS, iOS (XCTest), and Android (JUnit) test coverage and updated example app dashboard.

</details>

<details>
<summary><b>v2.3.x (May – July 2026)</b></summary>

### 2.3.2 (2026-07-24)

#### Fixes

- **Android**: Fixed a `FATAL EXCEPTION: NitroSseThread` crash that occurred when background reconnects attempted to invoke JS callbacks after the JS runtime/Dispatcher was invalidated (e.g., during Fast Refresh or component unmount). The client now safely catches the `Dispatcher has already been destroyed!` error and gracefully stops the stream.
- **Core (Android & iOS)**: Optimized connection teardown logic to prevent flushing buffered events to a dead JS runtime, reducing unnecessary bridge overhead.
- **Android**: Hardened error boundaries by catching `Throwable` instead of `Exception` in the interceptor block to safely handle generic JNI errors.

### 2.3.1 (2026-06-16)

#### Improvements

- **Dependencies Upgrade**: Updated `react-native-nitro-modules` and `nitrogen` to `0.35.9`, React Native to `0.85.3`, and React to `19.2.3`.
- **Example**: Refactored example app implementation and updated native project config for compatibility.

#### Fixes

- **iOS**: Fixed background task lifetime management by running UIApplication actions on main thread to avoid leaks.
- **iOS**: Fixed DevTools Network Inspector reporting by sending correct connection start and failure status codes.

### 2.3.0 (2026-05-19)

#### Features

- **JS**: Added JS-only mock streaming data engine supporting completely offline simulated streams (`replace` mode) and parallel mock event injection alongside real server streams (`inject` mode).
- **Example**: Added interactive **Mock Data Generator** configuration section inside example dashboard.
- **Dependencies Upgrade**: Updated `react-native-nitro-modules` and `nitrogen` to `0.35.6`.

</details>

<details>
<summary><b>v2.2.x (April 2026)</b></summary>

### 2.2.3 (2026-04-20)

#### Fixes

- **iOS**: Fixed compatibility with React Native < 0.82 by ensuring `requestId` is correctly cast to `id` when reporting network events, supporting both `NSString` and `NSNumber` identifiers.

### 2.2.2 (2026-04-18)

#### Fixes

- **Android**: Fixed an infinite restart loop when `monitorNetwork` is enabled by guarding against initial network detection being treated as an "interface change."
- **Android**: Fixed a race condition in the asynchronous state machine where `restart()` could fail because a pending cleanup task would cancel the newly initiated connection attempt.

### 2.2.1 (2026-04-18)

#### Fixes

- **Android**: Fixed a `SecurityException` crash when starting the connection. Added `ACCESS_NETWORK_STATE` and `INTERNET` permissions to `AndroidManifest.xml` and implemented crash-safe network monitoring registration.

### 2.2.0 (2026-04-14)

#### Features

- **Network Monitoring API**: Exposed `monitorNetwork` boolean in `SseConfig`. When enabled (default), the client intelligently hibernates during system-wide network loss and resumes upon reconnections to conserve battery and CPU.
- **Dependencies Upgrade**: Updated `react-native-nitro-modules` and `nitrogen` to `0.35.4`.

#### Reliability & Stability

- **iOS Memory Management**: Completely overhauled background app lifecycle handling (added exact app state tracking with `isAppInBackground` and proper `cleanupBackgroundTask()` execution) to prevent persistent background task leaks and Watchdog terminations.
- **iOS Network Resilience**: Enhanced `NWPathMonitor` integration to jump-start stream recovery without waiting for timeouts when network interfaces re-activate.
- **Android CPU/Memory Optimization**: Fixed a critical bug in JSI event dispatching where delayed flushes (`postDelayed`) were accumulating indiscriminately. Overhauled the buffering logic with `flushRunnable` to clear and resolve timer overheads.

</details>

<details>
<summary><b>v2.1.x (March – April 2026)</b></summary>

### 2.1.1 (2026-04-02)

#### Infrastructure & Maintenance

- **React Native**: Updated to `0.83.4` for improved stability and New Architecture compatibility.
- **Nitro Modules**: Synchronized `react-native-nitro-modules` and `nitrogen` versions across the library and example app to ensure consistent Codegen and build reliability on CI.
- **Package Size**: Excluded native unit tests (`ios/Tests` and `android/src/test`) from the published npm package to reduce noise and installation size for consumers.

### 2.1.0 (2026-03-31)

#### Features

- **Native JSON Parsing**: Added `autoParseJSON` to `SseConfig`. When enabled, message data is parsed as JSON in the background native thread and exposed via `parsedData` in the `SseEvent`. This significantly improves performance for high-frequency or heavy-payload streams by offloading CPU-intensive JSON parsing from the JavaScript thread to the platform's native JSON engine.

#### Improvements

- **Native Unit Testing**: Added a comprehensive suite of native tests for both Android (Kotlin) and iOS (Swift) to verify JSON parsing accuracy, including support for nested objects and arrays.
- **Thread Safety**: Hardened the internal state machine to ensure consistent configuration access during background processing.

</details>

<details>
<summary><b>v2.0.x (March 2026)</b></summary>

### 2.0.0 (2026-03-31)

#### ⚠️ Breaking Changes

- **Client Factory**: The `createNitroSse()` function now returns an `SseClient` object instead of the native `NitroSse` object. This allows for typed event listeners and internal state management. Ensure you update your type references (e.g., `useRef<SseClient>(null)`).

#### Features

- **Typed Event Emitters**: Supported industry-standard `.addEventListener(type, listener)` and `.removeEventListener(type, listener)` for a more intuitive developer experience.
  - Granular logic separation based on the SSE `event:` field (e.g., `sse.addEventListener('update', ...)`).
  - Automatic dispatching to pre-defined system types: `'open'`, `'message'`, `'error'`, `'close'`, and `'heartbeat'`.
  - Fully type-safe TypeScript implementation powered by a high-performance JS wrapper.
- **Custom Reconnection Logic**: Added support for fine-tuned backoff and jitter in `SseConfig`.
  - `retryIntervalMs`: Initial delay for reconnection attempts (default: 1000ms).
  - `maxRetryIntervalMs`: Maximum delay between reconnection attempts (default: 30000ms).
  - `jitterFactor`: Randomization factor (0.0 to 1.0) to prevent the "thundering herd" problem (default: 0.5).
- **Reconnection Limits**: Added `maxReconnectAttempts` to `SseConfig`.
  - Allows limiting continuous reconnection attempts before stopping (default: `-1` for infinite, `0` to disable).

#### Improvements

- **Native Logic Consistency**: Standardized the reconnection algorithm across Android (Kotlin) and iOS (Swift) to ensure predictable behavior on both platforms.
- **Testing**: Updated Android (Kotlin), iOS (Swift), and Jest unit tests to cover new algorithms and the new `SseClient` wrapper.

#### Fixes

- **iOS**: Fixed a regression where `SseConfig` parameters (intervals, jitter, limits) were lost when using an `onBeforeRequest` interceptor.

</details>

<details>
<summary><b>v1.6.x (March 2026)</b></summary>

### 1.6.2 (2026-03-17)

#### Infrastructure

- **Nitro**: Updated `react-native-nitro-modules` and `nitrogen` to `0.35.2`.
- **Nitro**: Migrated `nitro.json` to the new platform-specific autolinking syntax introduced in 0.35.1.

### 1.6.1 (2026-03-12)

#### Fixes

- **iOS**: Fixed a compilation error where `config.backgroundExecution` (Optional Bool) was used directly in an `if` statement.
- **iOS**: Resolved a Swift warning by changing an unused `var` mutation to a `let` constant in `updateHeaders`.

### 1.6.0 (2026-03-12)

#### Reliability & Stability

- **Thread-Safe State Machine**: Refactored iOS threading to eliminate data races during concurrent start/stop/reload actions. Fixed potential deadlocks in `deinit` and `start()` using queue-aware `DispatchSpecificKey`. Resolved race conditions in `onBeforeRequest` interceptor to prevent overwriting updated headers.
- **Background Support**: Implemented `backgroundExecution` flag for both iOS and Android to keep streams alive in the background.
- **Zero-Loss Buffering**: Replaced tail-drop with forced flushing when `maxBufferSize` is reached.
- **Improved Timeouts**: Default `readTimeoutMs` increased to 5 minutes for better stability on idle streams.
- **Accuracy Fixes**: Fixed Android's byte counter to be cumulative across reconnections.
- **JS Reload Safety**: Synchronous native cleanup to prevent "ghost connections" during hot reloads.

#### Developer Experience (DX)

- **Native Unit Tests**: Added comprehensive test suites for versioning, auth resets, and stats on both platforms.
- **JSDoc Updates**: Improved documentation and added `@default` tags for all config options.
- **Interceptor Safety**: Added native timeouts for `onBeforeRequest` to prevent app hangs.

#### Infrastructure & Example

- **Example App**: Refactored architecture and added a detailed event inspector.

</details>

<details>
<summary><b>v1.5.x (March 2026)</b></summary>

### 1.5.0 (2026-03-06)

#### Features

- **Request Interceptors (Middleware)**: Added `onBeforeRequest` to `SseConfig`. This allows for asynchronous dynamic header updates (e.g., refreshing authentication tokens) before any connection or reconnection attempt.
- **Smart Auth Recovery**: Implemented automatic recovery for `HTTP 401` (Unauthorized) and `403` (Forbidden). The client now triggers the interceptor to refresh credentials and reconnects in the background without manually stopping the session.
- **Security & Stability**: Added a "Max Auth Retries" guard (limit to 3 consecutive failures) to prevent infinite loops and battery drain in case of hosed credentials.
- **Race Condition Prevention**: Hardened the native state machine (Android/iOS) to handle concurrent start/stop actions safely during asynchronous middleware execution.
- **SSE Spec Compliance**: Added support for the `HTTP 204 No Content` status code. The client now correctly stops the connection without retrying when the server signals no further data.
- **HTTP Status Codes**: Both iOS and Android now report the actual `statusCode` (e.g., 200, 401, 429) in `open`, `message`, and `error` events, allowing for better JS-side error handling.
- **Configurable Timeouts**: Added `connectionTimeoutMs` and `readTimeoutMs` to `SseConfig` to allow fine-tuning for different network environments and heartbeat intervals.
- **Improved Android Heartbeat**: Enhanced the heartbeat detection logic to better capture SSE comments.
- **Reliable Error Delivery**: Improved buffer management to ensure all events (including fatal errors) are flushed to JavaScript before the connection is disposed.
- **Request Interceptor**: Now correctly executes before _every_ connection and reconnection attempt, ensuring headers are always fresh.
- **Header Merging**: Interceptors now merge new headers with existing ones instead of replacing them.
- **Auth Retry Fixes**: Corrected the auth retry limits and ensured recovery only triggers when an interceptor is present.
- **iOS Timeout Fix**: Properly applied `connectionTimeoutMs` to `URLSessionConfiguration` on iOS.

#### Improvements

- **Example App**: Updated the example application to visualize HTTP status codes and provide clearer debugging information.

</details>

<details>
<summary><b>v1.4.x (March 2026)</b></summary>

### 1.4.1 (2026-03-05)

#### Fixes

- **iOS**: Fixed a critical build error where `NitroSseNetworkInspector.h` was not found in the Umbrella Header when using modular headers (CocoaPods). Added the header to `s.source_files` in the podspec to ensure correct visibility.

### 1.4.0 (2026-03-05)

#### Features

- **DevTools Integration**: Added initial support for the **React Native 0.83+ DevTools Network Tab**. SSE connections are now visible in the Network tab on both Android and iOS, displaying request/response headers, status codes, and connection timing.
  - _Note: Real-time event stream data visibility is currently limited by the React Native DevTools implementation itself._
- **Dependency Update**: Updated `react-native-nitro-modules` and `nitrogen` to `0.35.0`.
- **Performance & Stability**: Refined reconnection logic and native resource management to comply with the latest Nitro standards.

#### Fixes

- **Android**: Updated native JNI initialization to fix the breaking change in **Nitro 0.35.0** for Kotlin HybridObjects, resolving potential memory leaks.
- **iOS**: Improved native inspector reporting to prevent duplicate entries and crashes in the React Native C++ layer.

</details>

<details>
<summary><b>v1.3.x (March 2026)</b></summary>

### 1.3.1 (2026-03-04)

#### Fixes

- **CI/CD**: Improved release reliability by verifying versions directly against the npm registry instead of relying solely on Git tags.

### 1.3.0 (2026-03-04)

#### Features

- **CI/CD**: Improved release security by making the `Continuous Release` workflow dependent on `CI` workflow success.
- **Testing**: Added comprehensive Native Unit Tests for both Android (Kotlin) and iOS (Swift) covering core algorithms: buffer management, exponential backoff, and heartbeat scanning.

#### Fixes

- **Android**: Fixed a fragile heartbeat detection logic in the network interceptor by implementing a stateful scanner for SSE comments.
- **Android**: Resolved race conditions in `updateHeaders` and `performConnection` using synchronization and volatile fields.
- **iOS**: Major refactoring of `NitroSse.swift` to remove dead code and improve thread-safety in event handlers using weak references.
- **Performance**: Ensured `Last-Event-ID` is correctly persisted on both Android and iOS to prevent data loss during automatic reconnections.

</details>

<details>
<summary><b>v1.2.x (February – March 2026)</b></summary>

### 1.2.3 (2026-03-04)

#### Fixes

- **Android**: Fixed a critical memory leak by properly removing the lifecycle observer and shutting down the background handler thread when the module is disposed.

### 1.2.2 (2026-03-02)

#### Features

- **Dependency Update**: Updated `react-native-nitro-modules` and `nitrogen` to `0.34.1`.

### 1.2.1 (2026-02-27)

#### Fixes

- **iOS**: Fixed a compilation error in `establishConnection` caused by missing optional unwrapping.
- **iOS**: Improved session isolation in `SseHandler` to prevent cross-session event leakage.

### 1.2.0 (2026-02-27)

#### Features

- **Dependency Update**: Updated `react-native-nitro-modules` and `nitrogen` to `0.34.0`.
- **Testing**: Added more comprehensive Unit Tests for `restart()` and `setLastProcessedId()`.
- **Integration Test**: Added a local SSE Test Server (`example/sse-server.js`) and `yarn server` script for manual testing.
- **Example App**: Completely refactored the example app with a modern Dark Mode UI, real-time stats dashboard, and configurable connection settings.

#### Fixes

- **Core**: Fixed a critical race condition in `restart()` that caused connections to immediately close and reconnect after the first message.
- **Android**: Added instance validation in `EventSource` callbacks to ignore events from stale or closed connections.

</details>

<details>
<summary><b>v1.1.x – v1.0.x (February 2026)</b></summary>

### 1.1.0 (2026-02-23)

#### Features

- **Dependency Update**: Updated `react-native-nitro-modules` and `nitrogen` to `0.33.9`.

### 1.0.2 (2026-02-11)

#### Features

- **Android**: Added App Foreground/Background transition handling (Hibernation pattern). The connection now automatically pauses when the app is in the background and resumes when returning to the foreground, parity with iOS.

#### Fixes

- **Android**: Added missing `androidx.lifecycle` dependency for lifecycle detection.

### 1.0.1 (2026-02-11)

#### Fixes

- **iOS**: Prevented duplicate `NotificationCenter` observers in `setup()`.
- **Android**: Added check to prevent multiple concurrent connections in `start()`.
- **Android**: Improved resource management by reusing `OkHttpClient` and canceling old `EventSource` before reconnection.

### 1.0.0 (2026-02-11)

#### Features

- **Stable Release**: Initial stable release of `react-native-nitro-sse`.
- **Dependency Update**: Updated `react-native-nitro-modules` to `0.33.8` for improved stability and performance.

</details>

<details>
<summary><b>v0.1.0-beta.x (February 2026)</b></summary>

### 0.1.0-beta.4 (2026-02-07)

#### CI/CD

- **Continuous Release**: Enabled fully automated releases. Pushing a new version to `main` now automatically creates a GitHub Release and publishes to npm.

### 0.1.0-beta.3 (2026-02-07)

#### Fixes

- **Podspec**: Updated repository URL in `NitroSse.podspec` to match the new organization.

### 0.1.0-beta.2 (2026-02-07)

#### ⚠️ Breaking Changes

- **Factory Pattern**: The library now exports a factory function `createNitroSse()` instead of a singleton instance. This allows multiple concurrent SSE connections.
  - **Old usage**:
    ```typescript
    import { NitroSseModule } from 'react-native-nitro-sse';
    NitroSseModule.setup({ url: '...' }, callback);
    ```
  - **New usage**:
    ```typescript
    import { createNitroSse } from 'react-native-nitro-sse';
    const sse = createNitroSse();
    sse.setup({ url: '...' }, callback);
    sse.start();
    ```

#### Features

- **Multiple Concurrent Connections**: You can now create as many independent SSE connections as needed.
- **Manual Flush**: Added `.flush()` method to forcefully send buffered events to JS immediately.
- **Restart**: Added `.restart()` method to force a reconnection from the client side.
- **Connection Status**: Added `.isConnected()` method to check the active state of the connection synchronously.

#### Improvements

- **Stability**: Enhanced native implementation (kotlin/swift) for robust connection handling.
- **Tests**: Comprehensive unit tests covering the new factory pattern and methods.
- **Cleanup**: Removed unused coverage artifacts and optimized build configuration.

</details>
