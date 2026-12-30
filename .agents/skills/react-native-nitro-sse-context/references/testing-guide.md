# Testing Guide & Strategy — react-native-nitro-sse

This document details the multi-layered testing strategy (JavaScript/Jest, Android Native Unit Tests, iOS Native Unit Tests) and CLI commands for `react-native-nitro-sse`.

---

## 1. 3-Tier Testing Architecture

Because the library interfaces directly with OS-level networking and hardware lifecycle events, testing is divided into 3 distinct layers:

```text
                  ┌──────────────────────────────┐
                  │ Layer 1: JS/TS API (Jest)    │
                  │ src/__tests__/index.test.tsx │
                  └──────────────┬───────────────┘
                                 │
         ┌───────────────────────┴───────────────────────┐
         ▼                                               ▼
┌─────────────────────────────┐         ┌─────────────────────────────┐
│ Layer 2: Android Native     │         │ Layer 3: iOS Native         │
│ android/src/test/java/...   │         │ ios/Tests/...               │
│ (JUnit + Virtual Time)      │         │ (XCTest + Mock Dispatcher)  │
└─────────────────────────────┘         └─────────────────────────────┘
```

---

## 2. Layer 1: JavaScript & TypeScript Unit Tests (Jest)

- **File Location**: `src/__tests__/index.test.tsx`
- **Objective**:
  - Verifies public API functions `createNitroSse()`, `getState()`, and `NitroSseClient.ts`.
  - Validates registration and removal of typed event listeners (`addEventListener` & `removeEventListener`).
  - Ensures lifecycle events reach only their own listeners, and named events only `<name>` listeners.
  - Tests option validation, `autoParseJSON`, `onBatch`, `setHeaders` and heartbeat forwarding. `FetchSseDriver.test.ts` covers the Web driver, `useNitroSse.test.tsx` the hook with a hand-written harness, and `useNitroSse.react.test.tsx` the hook in React Native's own renderer (effect order, StrictMode, state updates).
- **Execution Command**:
  ```bash
  yarn test
  ```

---

## 3. Layer 2: Android Native Unit Tests (Kotlin + JUnit)

- **File Location**: `android/src/test/java/com/margelo/nitro/nitrosse/`
- **Test Suite List**:
  - `NitroSseLogicTest.kt`: Tests core logic of `NitroSse.kt` (State machine, backoff, versioning, config parameter validation for `NaN`/infinity/negative numbers, interceptor timeouts).
  - `NitroSseCoordinatorTest.kt`: Tests thread coordination, combining event buffering with custom dispatchers and network monitor generation tracking.
  - `AndroidSseDispatcherTest.kt` & `TestSseDispatcher.kt`: Virtual-time dispatcher allowing immediate execution of async tasks without requiring real Android OS HandlerThreads.
  - `SseEventInboxTest.kt`: Tests the order and batching of events handed from OkHttp's thread to the dispatcher.
  - `SseDeliveryGateTest.kt` & `NitroSseBackpressureTest.kt`: Test the limit on events waiting for JS, the latter over real sockets; a blocked JS thread is simulated by not acknowledging batches.
- **Execution Command**:
  ```bash
  yarn test:android
  ```
  _(Navigates to `example/android` and runs Gradle task `:react-native-nitro-sse:testDebugUnitTest`)._

---

## 4. Layer 3: iOS Native Unit Tests (Swift + XCTest)

- **File Location**: `ios/Tests/`
- **Test Suite List**:
  - `NitroSseWireProtocolTests.swift`: Tests WHATWG Server-Sent Events HTTP framing, multi-line data, comments, ID reset/null handling, retry directives, and UTF-8 multibyte chunk buffering.
  - `SseConnectionHandlerTests.swift`: Tests native `URLSessionDataDelegate` connection, response headers, `text/event-stream` validation, and HTTP 204/429 status codes.
  - `MockParserDelegate.swift`: Records everything `SseEventParser` reports; shared by the parser tests.
  - `InertURLProtocol.swift`: Accepts every request and never answers. Use it (`protocolClasses: [InertURLProtocol.self]`) in tests that call the delegate methods themselves: a real refused connection would race with them.
  - `MockURLProtocol.swift`: In-memory `URLProtocol` for deterministic, offline HTTP/SSE simulation without real socket servers.
  - `NitroSseTests.swift`: Tests state transitions, config parameter validation (`testReconnectStrategyValidation`, `testEventBufferMaxBufferSizeValidation`), header replacement, restarts, flushing, and error retries in Swift.
  - `NitroSseCoordinatorTests.swift`: Tests coordination between `SseEventBuffer`, `SseReconnectStrategy`, `SseNetworkMonitor`, and `SseLifecycleManager`.
  - `SseDeliveryGateTests.swift` & `NitroSseBackpressureTests.swift`: Same as on Android. They use a local TCP server, because `MockURLProtocol` cannot show whether reading pauses.
  - `MockSseDispatcher.swift`: Synchronous mock dispatcher to test async logic on main/test threads without thread leaks.
  - Wait for something that must happen with `testWaitTimeout`, never a short value of your own: CI machines can stall for several seconds. Keep a short wait only for an inverted expectation.
- **Execution Command**:
  ```bash
  yarn test:ios
  ```
  _(Runs `scripts/test-ios.sh`, auto-selecting an available iPhone simulator — preferring a booted one, then the newest iOS runtime — or `IOS_SIMULATOR_DESTINATION` if set, and invokes `xcodebuild test` on `example/ios/NitroSseExample.xcworkspace`)._

---

## 5. CLI Testing Commands Summary

| Task                     | Command             | Description                                                                                |
| ------------------------ | ------------------- | ------------------------------------------------------------------------------------------ |
| **TypeScript Typecheck** | `yarn typecheck`    | Validates TypeScript types using `tsc --noEmit`.                                           |
| **ESLint Check**         | `yarn lint`         | Lints `.ts`, `.tsx`, and `.js` files.                                                      |
| **ESLint Fix**           | `yarn lint --fix`   | Automatically fixes code formatting and lint errors.                                       |
| **JS Unit Tests**        | `yarn test`         | Runs Jest unit tests for the JS API, hook & Web driver.                                    |
| **Android Tests**        | `yarn test:android` | Runs Kotlin unit tests via Gradle.                                                         |
| **iOS Tests**            | `yarn test:ios`     | Runs Swift unit tests via `xcodebuild`.                                                    |
| **Full Native Tests**    | `yarn test:native`  | Runs both `test:android` and `test:ios`.                                                   |
| **Complete CI Workflow** | `yarn ci`           | Runs lint + typecheck + JS test + build library + Native tests + Android/iOS build checks. |

---

## 6. Canonical Testing URL Convention

All unit and integration tests across all layers (TypeScript, Kotlin, and Swift) MUST use the canonical test endpoint constant instead of arbitrary or random URLs

```typescript
// TypeScript (Jest)
const TEST_URL = 'http://localhost:33333/events';
```

```kotlin
// Kotlin (Android JUnit / Robolectric)
private const val TEST_URL = "http://localhost:33333/events"
```

```swift
// Swift (iOS XCTest)
private let TEST_URL = "http://localhost:33333/events"
```

- Standardizes test endpoint configurations to match the local SSE test server (`yarn server`, `example/script/sse-server.mjs`).
- Prevents test flakiness and disparate URL definitions across multi-platform test suites.
