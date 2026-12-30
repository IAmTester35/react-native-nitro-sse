# Technical Architecture — react-native-nitro-sse

This document explains the technical architecture of `react-native-nitro-sse`, including the Nitro Modules JSI layer, Threading Serialization model, Backpressure Buffer system, Lifecycle & Network management, and React Native DevTools Inspector integration.

---

## 1. Nitro JSI Binding Architecture

Unlike legacy EventSource libraries running over the asynchronous React Native Bridge (JSON stringification overhead), `react-native-nitro-sse` uses **Nitro Modules (JSI)**:

```text
[ JS Engine (QuickJS/Hermes) ]
              │ (Direct C++ JSI call)
              ▼
[ HybridObject C++ Glue (nitrogen/generated) ]
       ┌──────┴────────────────────────┐
       ▼                               ▼
[ Swift (iOS) ]                [ Kotlin (Android) ]
URLSession (Native)            OkHttp Call + SseEventReader
DispatchQueue (.utility)       HandlerThread ("NitroSseThread")
```

- **Spec Interface (`src/NitroSse.nitro.ts`)**: Declares the `NitroSse` TypeScript interface extending `HybridObject<{ ios: 'swift'; android: 'kotlin' }>`.
- **Nitrogen CLI**: Scans `NitroSse.nitro.ts` and automatically generates C++ headers, Swift protocols (`HybridNitroSseSpec`), and Kotlin abstract classes in `nitrogen/generated/`.
- **Autolinking (`nitro.json`)**: Configures `cxxNamespace: ["nitrosse"]`, native Swift implementation class `NitroSse`, and Kotlin implementation class `NitroSse`.

---

## 2. Threading Serialization Model

To prevent race conditions and ensure thread-safe callback invocation, the library uses **Single-Threaded Native Serialization**:

### iOS Dispatcher (`SseDispatcher`)
- Uses a dedicated `DispatchQueue` labeled `com.margelo.nitro.sse` with QoS `.utility`.
- `SseDispatchQueueDispatcher` wraps this queue and attaches a `DispatchSpecificKey` to verify `isCurrentDispatcher()` and `assertOnQueue()`.
- All mutable state variables (`isRunning`, `config`, `eventSource`, `lastProcessedId`, `connectionAttemptVersion`) **MUST be read/written exclusively on this dispatcher queue**.

### Android Dispatcher (`SseDispatcher`)
- Initializes a dedicated `android.os.HandlerThread("NitroSseThread")`.
- `AndroidSseDispatcher` wraps an `android.os.Handler` to dispatch all connection, teardown, logging, and event processing tasks onto this background looper thread.
- Dispatched events to JS (`onEvent`) are routed via Nitro Modules' C++ `CallInvoker` directly from `SseDispatcher`, avoiding main UI thread blocking while ensuring thread safety.
- `start()`, `stop()`, and `restart()` run on the JS thread, concurrently with the dispatcher. Every transition therefore changes `isRunning`, `connectionAttemptVersion`, and the state together under the instance monitor, **before** its events are sent, and the dispatcher gives up a transition whose attempt version is no longer current (`failAndStop`, `scheduleReconnect`).

---

## 3. Event Buffering & Batching (`SseEventBuffer`)

Under high-frequency SSE streams, delivering each chunk individually can overload the bridge and cause UI frame drops.

```text
Incoming SSE Chunks (Native Thread)
       │
       ▼
┌──────────────────────────────────────────┐
│ SseEventBuffer                           │
│ - Append event into internal array       │
│ - Check maxBufferSize (default: 1000)    │
│ - Timer: batchingIntervalMs (default: 0) │
└──────────────────────────────────────────┘
       │
       ▼ (Flush Array Batch)
JS Callback `onEvent(events: SseEvent[])`
```

- **`batchingIntervalMs`**: If > 0, events accumulate in native memory and flush to JS at fixed interval windows.
- **`maxBufferSize`**: Batch size threshold (default 1000); it does not limit memory, see Backpressure. When pending events exceed this limit, `SseEventBuffer` forces an immediate `flush()` to JS regardless of `batchingIntervalMs`.
- **Manual Flush**: JS can explicitly trigger `client.flush()` to force immediate dispatch of buffered events.
- **Order (Android)**: JS thread calls (`start()`, `restart()`, `flush()`) push and flush concurrently with the dispatcher. `push()` therefore adds the event at once, and `flush()` holds `deliveryLock` until the batch is handed over. `updateState` pushes under the instance monitor, so `state` events are sent in the order the state changed.
- **Backpressure (`SseDeliveryGate`)**: Weighs every stream event (text plus 512 bytes) from parsing until `NativeDriver` calls `acknowledgeBatch()`, once per `onEvent` batch after the listeners ran. At 16 MiB the buffer is flushed and reading pauses; at 8 MiB it resumes. Android blocks OkHttp's reader thread. iOS suspends the URLSession delegate queue, because `task.suspend()` does not stop a response that is already streaming; data waiting for the parser is limited to 1 MiB the same way. Always resume that queue when the transport ends, or the session leaks. On iOS the read timeout keeps counting during a pause. Web needs none of this: it reads on the JS thread.

---

## 4. Reconnection & Attempt Versioning (`SseReconnectStrategy`)

To prevent race conditions caused by outdated async callbacks arriving after a client reset or restart:

1. **`connectionAttemptVersion` Counter**: Increments by 1 on every `start()`, `stop()`, or `restart()`.
2. **Outdated Callback Guard**: Every network listener/callback compares its `attemptVersion` with `self.connectionAttemptVersion`. If mismatched, the callback aborts immediately without mutating client state.
3. **Exponential Backoff & Jitter**:
   - `retryIntervalMs` (default: 1000ms), `maxRetryIntervalMs` (default: 30000ms).
   - Random jitter (default factor: 0.5) prevents synchronized reconnect bursts across clients.
   - The backoff and the attempt counter reset only after a stable session: one that received a data event or stayed open for `minStableConnectionMs` (default: 10000ms). Comments do not count. An unstable session is backed off like an error, even on a clean close.
   - A server `retry:` value replaces the base delay of that backoff, capped by `maxRetryIntervalMs`.
4. **Input Parameter Hardening & Validation**:
   - iOS (`SseReconnectStrategy.swift`) and Android (`SseReconnectStrategy.kt`, `SseEventBuffer.swift`, `SseEventBuffer.kt`) strictly validate `retryIntervalMs`, `maxRetryIntervalMs`, `jitterFactor`, `maxReconnectAttempts`, `minStableConnectionMs`, and `maxBufferSize`.
   - If values are `NaN`, `infinity`, or negative (except `maxReconnectAttempts: -1`), fallback default values are applied. `jitterFactor` is clamped to `[0.0, 1.0]`.
5. **Header `Retry-After` Handling**: On HTTP 429 or 503 responses containing a `Retry-After` header, the client honors the specified delay plus 0.5s - 1.5s randomized jitter before retrying.
6. **Token Refresh Interceptor (`onBeforeRequest`)**:
   - Executes before every connection attempt (and auto-reconnect) to refresh expired tokens.
   - Protected by a timeout (`connectionTimeoutMs`) to prevent unhandled JS Promises from hanging native threads indefinitely.
   - On HTTP 401/403, triggers `onBeforeRequest` to refresh auth tokens up to `maxAuthRetries` (default: 3).
   - Its context (`attempt`, `lastStatusCode`) is derived from the events in `NitroSseClient._trackRequestContext`, once for all platforms. This relies on drivers sending the events of a failure before they call the interceptor again.
7. **Failure Reasons (`SseFailureClassifier`)**: Every failure has an `SseEventReason`, chosen by the classifier for transport, HTTP and parser failures and by the coordinator for the rest (`interceptor_error`, `auth_limit` when `onBeforeRequest` failures exhaust `maxAuthRetries`, `invalid_config`, `max_reconnect_attempts`, `server_closed`). It is carried by the `error` event and by the `reconnecting` / `failed` `state` event that follows it. A clean server close reports `server_closed` on the `state` event only. `reconnecting` is emitted for every scheduled retry, with `retryDelayMs` and `attempt`, and without them when `restart()` replaces a scheduled retry.

---

## 5. Mobile Lifecycle & Network Monitoring

### Lifecycle Management (`SseLifecycleManager`)
- **iOS**: Listens to `UIApplication.didEnterBackgroundNotification` and `willEnterForegroundNotification`.
  - If `backgroundExecution == false`: Flushes pending events, closes socket, and automatically resumes streaming on foreground.
  - If `backgroundExecution == true`: Requests `beginBackgroundTask` to extend socket activity as permitted by iOS.
- **Android**: Listens to lifecycle events via `ProcessLifecycleOwner.get().lifecycle`.
  - Pauses socket connection when app enters background (unless `backgroundExecution == true`) and resumes on foreground.

### Network Monitoring (`SseNetworkMonitor`)
- **iOS**: Monitors network interface changes via `Network.framework` (`NWPathMonitor`).
- **Android**: Listens to connectivity changes via `ConnectivityManager.NetworkCallback` with `NetworkCapabilities`.
- **Generation Tracking (`monitorGeneration`)**: Increments a generation counter when starting or stopping path monitoring to discard delayed async network callbacks from previous monitor instances.
- On connection loss: Transitions state to `PAUSED` and pauses socket. Automatically resumes when network becomes available.
- On interface transition (WiFi <-> Cellular) while active: Proactively triggers `restart()` to route streaming traffic over the new interface.

---

## 6. RN DevTools Inspector Integration

Enables live SSE stream monitoring in **React Native DevTools Network Inspector** (RN 0.83+):

- **iOS**: `NitroSseNetworkInspector` (Objective-C++ class) calls React Native C++ core APIs (`RCTNetworkTask` / Inspector hooks) to emit `reportRequestStart`, `reportResponseStart`, `reportResponseEnd`, and `reportRequestFailed`.
- **Android**: `NetworkInspector` (Kotlin class) interfaces with React Native Network Interceptor to log requests, responses, and cumulative byte size (`totalBytesReceived`).

---

## 7. JS Client

The `NitroSseClient.ts` wrapper drives an `SseDriver` (`NativeDriver` around the JSI object, or `FetchSseDriver` on Web). `createNitroSse(options)` validates the options and configures the driver once; changing the URL or an option means `dispose()` and a new client. It provides:

- **Typed Event Listeners (`addEventListener` / `removeEventListener`)**: Named server events (`event: <name>`) reach only `<name>` listeners; unnamed ones reach `message` listeners. `addEventListener` returns a function that removes the listener and does nothing after `dispose()`.
- **Reserved Lifecycle Names**: `open`, `error`, `close`, `heartbeat` and `state` listeners only receive lifecycle events. A server event using one of these names goes to `message` listeners (in `useNitroSse`: to `events[name]`).
- **JSON Parsing (`autoParseJSON`)**: `JSON.parse` runs here, on the JS thread, before `onBatch` and the listeners see the batch. Native code and `FetchSseDriver` only pass the raw `data` string.
- **Heartbeat Forwarding**: The client calls `setHeartbeatEventsEnabled` so that comments cross JSI only while a `heartbeat` listener is registered. Metrics and `readTimeoutMs` do not depend on it.
- **Headers (`setHeaders`)**: Replaces the static headers from the next connection attempt; `onBeforeRequest` headers are merged on top. Header names are matched ignoring case in `sanitizeHeaders` and in each driver's merge.
- **Event Names**: Listener names are trimmed, so dispatch matches the server's name through `toListenerName` (`SseEventNames.ts`), in the client and in the hook. A name that is only whitespace is an unnamed event. `event.event` is not changed.
- **Event Shape**: Nitro delivers the flat struct with every field as a key. `NativeDriver` copies only the fields native set, so an event has the keys of its kind only, as on Web. The typed listener overloads are declared once, on `SseClient`.
- **Connection State API (`getState()`)**: Returns active `SseState` (`idle`, `connecting`, `open`, `reconnecting`, `paused`, `closed`, `failed`).

`useNitroSse` receives messages through an internal tap (`_setMessageTap`) and routes them to `onMessage` / `events[name]`. Its `headersRef` holds the headers in effect: the `headers` option, replaced by `setHeaders()` until the option's value changes. A change of `headers` also retries a client creation that failed.

Each entry file binds the hook to its own factory with `createUseNitroSse(createNitroSse)`. Shared code must not import a module that has `.native`/`.web` variants: the built ESM cannot name it with a file extension. `yarn check:esm` (after `yarn prepare`) checks this and that the Web entry does not reach the native packages. After `bob build`, `yarn prepare` runs `scripts/fix-declarations.mjs`. It removes the declaration maps, because the package publishes no source maps, and adds the file extension to relative imports in the type files, which TypeScript needs with `moduleResolution` `node16` or `nodenext`. `yarn check:esm` checks both.

In `package.json`, `types` comes first in `exports["."]`, so TypeScript never reads the `types` of the platform conditions below it. This is harmless while all entries have the same types. If they ever differ, remove the first one.
