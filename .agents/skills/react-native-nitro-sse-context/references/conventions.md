# Coding Conventions & Standards — react-native-nitro-sse

This document outlines coding standards, module organization, thread-safety invariants, and Separation of Concerns (SoC) rules across **TypeScript**, **Kotlin**, and **Swift**.

---

## 1. Separation of Concerns (SoC) Rules

The repository enforces responsibility boundaries:

1. **`src/NitroSse.nitro.ts` (JSI Spec Layer)**:
   - Contains ONLY TypeScript interface declarations representing C++ Hybrid Objects.
   - Does not contain business logic or external library imports other than `react-native-nitro-modules`.
2. **`src/SseInterface.ts` (Type Definitions Layer)**:
   - Pure type definitions, interfaces, enums, and DTOs (`SseConfig`, `SseEvent` (a union discriminated by `type`), `SseEventReason`, `SseStats`, `SseState`).
3. **`src/NitroSseClient.ts` (JS Business Layer)**:
   - Wraps the native `NitroSse` JSI object.
   - Manages Typed Event Listeners (`addEventListener`, `removeEventListener`).
   - Validates options and strips the JS-only ones (`onBeforeRequest`, `onBatch`, `autoParseJSON`) in `toDriverConfig` before the config reaches a driver. `credentials` stays: only the Web driver reads it (`SseDriverConfig`).
   - Runs `JSON.parse` for `autoParseJSON` (the only place message data is parsed) and dispatches events to listeners.
4. **Native Layers (`ios/` & `android/`)**:
   - Handles socket connections (Native URLSessionDataDelegate / OkHttp `Call`).
   - Enforces thread safety via Dispatchers.
   - Manages app lifecycle, network connectivity monitoring, and event buffering.

---

## 2. TypeScript Guidelines

- **Strict Typing**: `strict: true` must remain enabled in `tsconfig.json`. Avoid `any`; decoded JSON (`parsedData`) is `unknown` until the caller gives it a type.
- **Naming Conventions**:
  - `camelCase` for methods, parameters, and variables (`createNitroSse`, `lastProcessedId`).
  - `PascalCase` for Interfaces, Types, and Classes (`SseConfig`, `SseEvent`, `NitroSseClient`).
  - `PascalCase` for TypeScript file names (`NitroSseClient.ts`, `SseInterface.ts`), with Nitrogen specification files using the `.nitro.ts` suffix (`NitroSse.nitro.ts`).
- **Exports**: Expose public APIs explicitly, and identically, in the three entries `src/index.ts`, `src/index.native.ts` and `src/index.web.ts`. External projects must not import internal implementation files directly.

---

## 3. Swift Guidelines (iOS)

- **Safety & Memory Management**:
  - Always use `[weak self]` in asynchronous closures (`dispatcher.async`, timers, completion handlers) to prevent retain cycles.
  - Decorate with `@DoNotStrip` or inherit from Nitrogen-generated `HybridNitroSseSpec`.
- **Thread Safety Invariants**:
  - Any method mutating `NitroSse.swift` state MUST execute via `dispatcher.async` or `dispatcher.sync`.
  - Always call `dispatcher.assertOnQueue()` at the top of private helper methods to detect invalid queue access early during Debug builds.
- **Naming Conventions**:
  - `camelCase` for variables and functions (`establishConnection`, `connectionAttemptVersion`).
  - `PascalCase` for Structs, Classes, and Enums (`SseEventBuffer`, `SseReconnectStrategy`).
  - Separate protocol extensions cleanly (e.g., `extension NitroSse: SseConnectionDelegate`).

---

## 4. Kotlin Guidelines (Android)

- **Null Safety & Thread Safety**:
  - Use Atomic data types for cross-thread counters and flags (`AtomicBoolean`, `AtomicInteger`, `AtomicLong`, `AtomicReference`).
  - Enforce synchronization (`synchronized(this)`) when reading or writing `config` or `client` instances.
  - Check `isRunning` or a resume flag (`wasRunningBefore*`) and act on it inside the same `synchronized(this)` block: `stop()` runs on the JS thread and may otherwise land in between and be undone.
  - Apply `@DoNotStrip` on `NitroSse` class and main constructor to prevent ProGuard / R8 stripping in release builds.
- **Threading & Looper**:
  - All connection management operations MUST be posted to `sseDispatcher` (`HandlerThread`).
  - Dispatched `onEvent` callbacks back to JS are routed via Nitro's `CallInvoker` from `sseDispatcher` (`HandlerThread`), removing Main UI thread overhead.
- **Naming Conventions**:
  - Adhere to standard Kotlin coding conventions.
  - Constants in `companion object` use `UPPER_SNAKE_CASE` (e.g., `private const val TAG = "NitroSse"`).

---

## 5. HTTP Error Handling & Reconnection Rules

All native implementations MUST adhere to the following HTTP status code matrix:

| HTTP Code | Mandatory Native Behavior | Target Connection State |
| --- | --- | --- |
| **200 OK** | Emit `open` event, reset auth counter; backoff resets once the session is stable (it received an event or stayed open for `minStableConnectionMs`). | `SseState.OPEN` |
| **204 No Content**, other 2xx, unfollowed 3xx, wrong `Content-Type` | Emit `error` event with `reason` `invalid_response`, cancel socket, DO NOT retry. | `SseState.FAILED` |
| **400 Bad Request** and other 4xx not listed below | Emit `error` event with `reason` `http_error`, close socket, do not retry. | `SseState.FAILED` |
| **401 / 403 Auth Error** | If `onBeforeRequest` is configured, increment `consecutiveAuthErrors` and attempt token refresh (`reason` `auth_error`, up to `maxAuthRetries`, default 3). Stop if no interceptor (`auth_error`) or retries exhausted (`auth_limit`). | `SseState.RECONNECTING` (or `FAILED`) |
| **429 Rate Limit / 503** | `reason` `http_error`. If `Retry-After` header present, pause for specified duration + random Jitter. Fallback to exponential backoff without `Retry-After`. | `SseState.RECONNECTING` (or `FAILED`) |
| **408 / other 5xx** | Emit `error` event with `reason` `http_error`, schedule reconnect with exponential backoff. | `SseState.RECONNECTING` (or `FAILED`) |
| **Timeout (-1001 / SocketTimeout)** | Emit `error` with `reason` `read_timeout`/`connect_timeout`, schedule reconnect. | `SseState.RECONNECTING` (or `FAILED`) |

`FAILED` replaces `RECONNECTING` when `maxReconnectAttempts` is reached (`reason` `max_reconnect_attempts`). An `error` event carries `statusCode` only for an HTTP response's status, never a transport error code.

---

## 6. Connection Attempt Versioning & Generation Tracking Rules

All asynchronous socket, timer, or network path callbacks **MUST** verify generation counters or attempt versions before mutating client state:

1. **`connectionAttemptVersion`**:
   All asynchronous socket or timer callbacks **MUST** accept an `attemptVersion: Int` parameter.

   ```swift
   // Swift Example
   func connectionDidFail(error: Error, attemptVersion: Int) {
       dispatcher.async { [weak self] in
           guard let self = self, self.isRunning, attemptVersion == self.connectionAttemptVersion else {
               return // Discard stale callback
           }
           // Processing error...
       }
   }
   ```

   If `attemptVersion != currentVersion`, the callback terminates immediately without logging errors or modifying client connection state.

2. **`monitorGeneration`**:
   `SseNetworkMonitor` implementations (iOS & Android) increment a `monitorGeneration` counter on `start()` and `stop()` to discard queued background path updates from previous path monitor instances.

---

## 7. Testing URL Convention

All test files (TypeScript, Kotlin, Swift) MUST use the unified canonical test URL constant:

- `TEST_URL = 'http://localhost:33333/events'`
  Avoid using ad-hoc, random, or arbitrary endpoint URLs. The local test server (`yarn server`, `example/script/sse-server.mjs`) listens there.
