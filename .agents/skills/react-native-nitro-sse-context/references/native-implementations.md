# Native Implementations — react-native-nitro-sse

This document provides a detailed breakdown of the native source code implementations on **iOS (Swift)** and **Android (Kotlin)** within `react-native-nitro-sse`.

---

## 1. iOS Implementation (`ios/`)

The iOS implementation is built on native Apple Foundation `URLSession` (`URLSessionDataDelegate`) and a dedicated WHATWG SSE parser (`SseEventParser`), removing third-party dependencies completely.

### iOS Module List

1. **`NitroSse.swift`**:
   - Primary class inheriting from `HybridNitroSseSpec`.
   - Implements JSI spec methods: `setup`, `start`, `stop`, `restart`, `flush`, `setLastProcessedId`, `setHeaders`, `setHeartbeatEventsEnabled`, `acknowledgeBatch`, `getStats`, `getState`.
   - Listens to `SseConnectionDelegate` to handle open events (carrying raw `HTTPURLResponse` for DevTools inspector), message chunks, heartbeat comments, and socket failures.
2. **`SseConnectionHandler.swift`**:
   - Implements `SseEventParser` strictly conforming to WHATWG SSE specification (line break framing, comments, multi-line data, ID resets, and retry directives).
   - Implements `RealSseEventSource: NSObject, URLSessionDataDelegate, SseEventSource` to manage raw HTTP stream tasks, validate status codes and `Content-Type: text/event-stream`, and deliver events to `SseDispatcher`.
   - Factory `SseConnectionHandler.createEventSource(...)` configuring custom HTTP headers, method (GET/POST), connect/read timeouts, and custom protocol classes (for testing).
3. **`SseDispatchQueueDispatcher.swift` & `SseDispatcher.swift`**:
   - `SseDispatcher` protocol defines the threading queue interface.
   - `SseDispatchQueueDispatcher` wraps `DispatchQueue(label: "com.margelo.nitro.sse", qos: .utility)` ensuring all state mutations execute on a single background queue.
4. **`SseEventBuffer.swift`**:
   - Manages buffering of `SseEvent` objects in native memory.
   - Schedules batch flushing via `DispatchSourceTimer` based on `batchingIntervalMs` or forces immediate flushing upon reaching `maxBufferSize`.
   - `SseDeliveryGate.swift` limits the memory of events JS has not processed yet (see Backpressure in `architecture.md`); `RealSseEventSource` pauses reading by suspending its delegate queue.
5. **`SseLifecycleManager.swift`**:
   - Registers NotificationCenter observers for `UIApplication.didEnterBackgroundNotification` and `willEnterForegroundNotification`.
   - Manages `UIBackgroundTaskIdentifier` to extend background execution when `backgroundExecution: true`.
6. **`SseNetworkMonitor.swift`**:
   - Uses `Network.framework` (`NWPathMonitor`) to detect internet loss or network interface switching (WiFi -> Cellular).
   - Employs `monitorGeneration` tracking to safely discard path update callbacks from previous monitor instances.
7. **`SseReconnectStrategy.swift`**:
   - Calculates delay duration (in milliseconds) for subsequent reconnect attempts using Exponential Backoff with Random Jitter.
   - Enforces parameter validation for `retryIntervalMs`, `maxRetryIntervalMs`, `jitterFactor`, `maxReconnectAttempts`, and `minStableConnectionMs`, applying defaults for `NaN`, infinity, or invalid negative values.
   - Tracks the open session and resets the backoff only after a stable one (`settleSession`).
8. **`NitroSseNetworkInspector.mm` / `.h`**:
   - Objective-C++ file serving as a bridge to React Native C++ core Network Inspector APIs.

---

## 2. Android Implementation (`android/`)

The Android implementation is built on plain **OkHttp** (`okhttp3.Call`, without the `okhttp-sse` artifact), a dedicated WHATWG SSE parser (`SseEventReader`) and **Android ProcessLifecycleOwner**.

### Android Module List (`com.margelo.nitro.nitrosse`)

1. **`NitroSse.kt`**:
   - Core class implementing `HybridNitroSseSpec`, annotated with `@DoNotStrip`.
   - Manages the SSE connection lifecycle over OkHttp, thread safety via `AndroidSseDispatcher`, and JS bridge interaction.
   - Provides a secondary constructor for virtual-time dispatcher injection during unit testing.
2. **`SseConnectionHandler.kt`**:
   - `RealSseEventSource` enqueues an OkHttp `Call`, validates the status code and `Content-Type`, and reads the body sequentially with `SseEventReader`. Forwards open, message, comment, retry, ID, close and failure callbacks to `SseConnectionDelegate`.
3. **`AndroidSseDispatcher.kt` & `SseDispatcher.kt`**:
   - Wraps an `android.os.HandlerThread("NitroSseThread")` and `Handler` to serialize all execution onto a dedicated background thread.
4. **`SseEventBuffer.kt`**:
   - Accumulates native `SseEvent` items and flushes them in batches directly on `sseDispatcher`, with `onEvent` callbacks safely routed to the JS thread via Nitro's `CallInvoker`.
   - Validates `maxBufferSize` thresholds against invalid numbers (`NaN`, infinity, <= 0).
   - `SseEventInbox.kt` hands events from OkHttp's thread to `sseDispatcher` with one posted task per batch. Do not post one task per event: Android's `MessageQueue` is a linked list, so each post gets slower as the backlog grows. Last event ID updates go through it too, and `lastProcessedId` changes only when the item is delivered; otherwise a dropped event would never be requested again.
   - `SseDeliveryGate.kt` limits the memory of events JS has not processed yet (see Backpressure in `architecture.md`); OkHttp's reader thread waits in `awaitCapacity()`.
5. **`SseLifecycleManager.kt`**:
   - Uses Android Jetpack's `DefaultLifecycleObserver` registered with `ProcessLifecycleOwner.get().lifecycle` to observe `ON_STOP` (app background) and `ON_START` (app foreground).
6. **`SseNetworkMonitor.kt`**:
   - Registers a `ConnectivityManager.NetworkCallback` to listen to network availability changes (`onAvailable`, `onLost`, `onCapabilitiesChanged`).
   - Employs `monitorGeneration` tracking to ignore outdated callback dispatches during start/stop cycles.
7. **`SseReconnectStrategy.kt`**:
   - Manages retry attempt counts (`currentReconnectAttempts`) and calculates delay durations with random Jitter (`Random.nextDouble`).
   - Resets the backoff only after a stable session (`settleSession`), as on iOS.
8. **`NetworkInspector.kt`**:
   - Reports network requests and byte counts to React Native Network Inspector for DevTools integration.

---

## 3. iOS - Android Component Mapping

| Feature | iOS (Swift) | Android (Kotlin) |
|---|---|---|
| Socket Parser Engine | `RealSseEventSource` (`URLSessionDataDelegate`) + `SseEventParser` | `RealSseEventSource` (`OkHttp`) + `SseEventReader` |
| Thread Serializer | `SseDispatchQueueDispatcher` (`GCD`) | `AndroidSseDispatcher` (`HandlerThread`) |
| App Lifecycle Observer | `SseLifecycleManager` (`NotificationCenter`) | `SseLifecycleManager` (`ProcessLifecycleOwner`) |
| Network Monitor | `SseNetworkMonitor` (`NWPathMonitor`) | `SseNetworkMonitor` (`ConnectivityManager`) |
| Network Tracing | `NitroSseNetworkInspector.mm` (ObjC++) | `NetworkInspector.kt` (Kotlin) |
