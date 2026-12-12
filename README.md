# react-native-nitro-sse

Server-Sent Events (SSE) client for React Native built on Nitro Modules (JSI) with seamless Web support, delivering low-latency streaming, resilient reconnection, and native-grade performance.

---

## Features

- **JSI Execution (Native)**: Direct synchronous JS-to-native calls via Nitro Modules on iOS and Android.
- **Universal Web Support**: Pure JS driver powered by the Fetch & ReadableStream API for React Native Web and Web browsers.
- **Reconnection**: Exponential backoff with jitter and HTTP 429 (`Retry-After`) handling.
- **Event Batching**: Configurable batch interval and buffer size limits.
- **Lifecycle & Network**: Automatic pause and resume on app state or network transitions.
- **Heartbeat Detection**: Inactive connection detection via SSE comment pings (`:`).
- **Diagnostics**: Network inspection via DevTools and local stream simulation in development.

---

## Platform Support

| Platform    | Implementation                           |
| :---------- | :--------------------------------------- |
| **iOS**     | Nitro Modules (JSI) + URLSession         |
| **Android** | Nitro Modules (JSI) + OkHttp             |
| **Web**     | Pure JS `FetchSseDriver` (Fetch Streams) |

---

## Installation

```sh
npm install react-native-nitro-sse react-native-nitro-modules
# or
yarn add react-native-nitro-sse react-native-nitro-modules
```

> **Note**: `react-native-nitro-modules` is a peer dependency required for iOS and Android native compilation. On Web, the library uses the pure JS Fetch driver and does not invoke native binaries.

<details>
<summary><b>Compatibility Matrix</b></summary>

| react-native-nitro-sse | react-native-nitro-modules |
| :--------------------- | :------------------------- |
| **3.0.0+**             | **0.37.2**                 |
| **2.3.0 - 2.4.2**      | **0.35.9**                 |
| **2.2.0 - 2.2.3**      | **0.35.4**                 |
| **2.0.0 - 2.1.1**      | **0.35.2**                 |
| **1.0.0 - 1.6.2**      | **0.34.1 - 0.35.2**        |

</details>

---

## Usage

| Approach             | Primary Use Case                                     | Lifecycle                                      |
| :------------------- | :--------------------------------------------------- | :--------------------------------------------- |
| **`useNitroSse`**    | React components & UI views                          | Automatic (bound to component mount/unmount)   |
| **`createNitroSse`** | Stores (Zustand/Redux), background tasks, singletons | Explicit (`setup`, `start`, `stop`, `dispose`) |

---

### 1. Declarative Hook (`useNitroSse`)

Used inside React functional components. Binds the stream to the component lifecycle.

```tsx
import { Text } from 'react-native';
import { useNitroSse } from 'react-native-nitro-sse';

interface StreamEvents {
  user_joined: { userId: string; username: string };
  price_update: { symbol: string; price: number };
}

export function EventStream() {
  const { state, isConnected } = useNitroSse<StreamEvents>({
    url: 'https://api.example.com/events',
    headers: { Authorization: 'Bearer TOKEN' },
    autoParseJSON: true,
    // Async interceptor called before initial connection & auto-reconnects
    onBeforeRequest: async () => {
      const token = await getFreshAuthToken();
      return { Authorization: `Bearer ${token}` };
    },
    onMessage: (e) => console.log(e.parsedData ?? e.data),
    onError: (e) => console.error(e.message),
    // Strongly-typed named event types ('event: <name>')
    events: {
      user_joined: (e) => console.log('User joined:', e.parsedData?.username),
      price_update: (e) => console.log('Price update:', e.parsedData?.price),
    },
  });

  return (
    <Text>
      Status: {state} ({isConnected ? 'Connected' : 'Disconnected'})
    </Text>
  );
}
```

<details>
<summary><b><code>useNitroSse</code> Options & Return Values</b></summary>

#### `UseNitroSseOptions`

Inherits all [`SseClientOptions`](#configuration-reference-sseclientoptions) options plus:

| Option          | Type                                                               | Default | Description                                              |
| :-------------- | :----------------------------------------------------------------- | :------ | :------------------------------------------------------- |
| `autoStart`     | `boolean`                                                          | `true`  | Starts streaming on mount or when URL changes.           |
| `events`        | `{ [K in keyof TEvents]?: (event: SseEvent<TEvents[K]>) => void }` | —       | Strongly-typed handlers for specific custom event types. |
| `onMessage`     | `(event: SseEvent) => void`                                        | —       | Handler for message events.                              |
| `onError`       | `(event: SseEvent) => void`                                        | —       | Handler for transport or connection errors.              |
| `onOpen`        | `(event: SseEvent) => void`                                        | —       | Handler for stream open events.                          |
| `onClose`       | `(event: SseEvent) => void`                                        | —       | Handler for stream close events.                         |
| `onHeartbeat`   | `(event: SseEvent) => void`                                        | —       | Handler for heartbeat ping comments (`:`).               |
| `onStateChange` | `(state: SseState) => void`                                        | —       | Handler for connection state transitions.                |

#### `UseNitroSseReturn`

| Property                 | Type                                        | Description                                                                                         |
| :----------------------- | :------------------------------------------ | :-------------------------------------------------------------------------------------------------- |
| `client`                 | `SseClient \| null`                         | Native client instance (`null` before initialization).                                              |
| `isReady`                | `boolean`                                   | True after initial mount and client initialization.                                                 |
| `state`                  | `SseState`                                  | `'idle' \| 'connecting' \| 'open' \| 'reconnecting' \| 'paused' \| 'stale' \| 'closed' \| 'failed'` |
| `isConnected`            | `boolean`                                   | True when connection is active.                                                                     |
| `start()`                | `() => void`                                | Starts the stream.                                                                                  |
| `stop()`                 | `() => void`                                | Stops the stream.                                                                                   |
| `restart()`              | `() => void`                                | Restarts the handshake (see lifecycle notes).                                                       |
| `flush()`                | `() => void`                                | Immediately flushes buffered events.                                                                |
| `updateHeaders(headers)` | `(headers: Record<string, string>) => void` | Updates headers without reconnecting.                                                               |
| `setLastProcessedId(id)` | `(id: string) => void`                      | Sets `Last-Event-ID` for reconnects; lost if the client is re-created.                              |
| `getStats()`             | `() => SseStats \| undefined`               | Returns connection metrics.                                                                         |
| `injectMockEvent(event)` | `(event: Partial<SseEvent>) => void`        | Injects a mock event (development only).                                                            |

</details>

---

### 2. Imperative Client (`createNitroSse`)

Used outside React component lifecycles:

- State management stores (Zustand, Redux, ...).
- Persistent connections spanning across screen navigation.
- Background and headless tasks (React Native Headless JS, background sync).
- Dedicated service classes or singleton modules.

```ts
import { createNitroSse } from 'react-native-nitro-sse';

const sse = createNitroSse();

sse.setup({
  url: 'https://api.example.com/events',
  headers: { Authorization: 'Bearer TOKEN' },
  autoParseJSON: true,
  // Dynamic header refresh for initial connection and auto-reconnects
  onBeforeRequest: async () => {
    const token = await getFreshAuthToken();
    return { Authorization: `Bearer ${token}` };
  },
});

// Event listeners
sse.addEventListener('message', (e) => console.log(e.parsedData ?? e.data));
sse.addEventListener('user_joined', (e) => console.log('Joined:', e.data));
sse.addEventListener('error', (e) => console.error(e.message));

// Connection controls
sse.start();

// Disposal
// sse.dispose();
```

---

## API & Configuration

<details>
<summary><b>Configuration Reference (<code>SseClientOptions</code>)</b></summary>

<a id="configuration-reference-sseclientoptions"></a>
<a id="configuration-reference-sseconfig"></a>

`SseClientOptions` is the configuration object accepted by `setup()` and `useNitroSse()`. It extends the native data struct `SseConfig` with dynamic client interceptors:

| Parameter              | Type                                    | Default  | Description                                                                                                                                           |
| :--------------------- | :-------------------------------------- | :------- | :---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`                  | `string`                                | —        | **Required**. Target SSE endpoint URL.                                                                                                                |
| `method`               | `'get' \| 'post'`                       | `'get'`  | HTTP method.                                                                                                                                          |
| `headers`              | `Record<string, string>`                | `{}`     | Request headers.                                                                                                                                      |
| `body`                 | `string`                                | —        | Body for POST requests.                                                                                                                               |
| `backgroundExecution`  | `boolean`                               | `false`  | (iOS) Continues streaming while app is in background.                                                                                                 |
| `batchingIntervalMs`   | `number`                                | `0`      | Batching delay in ms (`0` dispatches immediately).                                                                                                    |
| `maxBufferSize`        | `number`                                | `1000`   | Max buffer size before forcing event dispatch.                                                                                                        |
| `connectionTimeoutMs`  | `number`                                | `15000`  | Socket connection timeout in ms.                                                                                                                      |
| `readTimeoutMs`        | `number`                                | `300000` | Inactivity timeout in ms before reconnecting. Set to 2–3× the server heartbeat interval; see [Connection Lifecycle](#connection-lifecycle--recovery). |
| `retryIntervalMs`      | `number`                                | `1000`   | Base reconnect delay in ms. All platforms enforce a `1000ms` minimum effective floor (including server `retry:` directives).                          |
| `maxRetryIntervalMs`   | `number`                                | `30000`  | Maximum reconnect delay in ms before jitter; also caps server `retry:` and `Retry-After`.                                                             |
| `jitterFactor`         | `number`                                | `0.5`    | Jitter factor applied to reconnect delay (`0.0` to `1.0`).                                                                                            |
| `maxReconnectAttempts` | `number`                                | `-1`     | Max reconnect retries (`-1` = infinite, `0` = disabled).                                                                                              |
| `maxAuthRetries`       | `number`                                | `3`      | Max consecutive 401/403 retries with `onBeforeRequest`; see [semantics](#maxauthretries-semantics).                                                   |
| `autoParseJSON`        | `boolean`                               | `false`  | Parses JSON root objects (`'{...}'`) into `parsedData`. If `false`, use `data` and parse manually.                                                    |
| `monitorNetwork`       | `boolean`                               | `true`   | Automatically pauses/resumes on network changes.                                                                                                      |
| `onBeforeRequest`      | `() => Promise<Record<string, string>>` | —        | Async hook to refresh headers prior to connection attempts.                                                                                           |
| `mock`                 | `SseMockConfig`                         | —        | Mock stream configuration (development only).                                                                                                         |

</details>

<details>
<summary><b>Client Methods Reference (<code>SseClient</code>)</b></summary>

- **`start()`**: Initiates the connection. If called during reconnection backoff, immediately retries.
- **`stop()`**: Disconnects the stream without disposing the instance.
- **`restart()`**: Reconnects with a fresh connection handshake. Resets the auth retry counter, so it can be used to recover from `failed` (see [Connection Lifecycle & Recovery](#connection-lifecycle--recovery)).
- **`flush()`**: Flushes pending events in the buffer immediately.
- **`isConnected()`**: Returns boolean indicating if connection is active (`connecting`, `open`, `reconnecting`).
- **`getState()`**: Returns current `SseState`.
- **`getStats()`**: Returns comprehensive connection metrics across transport (`rawBytesReceived`, `decompressedBytesReceived`, `totalBytesReceived`, `chunksReceived`, `lastStatusCode`), parser (`totalEventsReceived`, `commentsReceived`, `linesParsed`, `parseErrors`, `serverRetryDelayMs`), latency (`connectedAt`, `timeToFirstByteMs`, `lastEventTime`, `lastHeartbeatTime`, `maxEventGapMs`), buffer (`eventsBuffered`, `peakBufferedEvents`, `bufferFlushCount`, `bufferOverflowCount`), and diagnostics/lifecycle (`connectionAttempts`, `reconnectCount`, `lastReconnectDelayMs`, `disconnectReason`, `lastErrorTime`, `lastErrorCode`).
- **`updateHeaders(headers)`**: Merges new headers into current configuration without closing the connection.
- **`setLastProcessedId(id)`**: Sets the event ID to send in `Last-Event-ID` on subsequent reconnections. Reset by every `setup()`; see [Last-Event-ID](#last-event-id).
- **`addEventListener(type, listener)`**: Subscribes to an event type (`'message'`, `'open'`, `'close'`, `'error'`, `'heartbeat'`, `'state'`, or custom event name).
- **`removeEventListener(type, listener)`**: Unsubscribes a specific listener.
- **`removeAllEventListeners(type?)`**: Unregisters all listeners (or listeners for a given event type).
- **`dispose()`**: Closes connection and releases native resources. Idempotent and safe to call multiple times.

</details>

<details>
<summary><b>Error Handling (<code>NitroSseError</code>)</b></summary>

Errors thrown by the library inherit from `NitroSseError`:

```ts
import { NitroSseError } from 'react-native-nitro-sse';

try {
  // ...
} catch (err) {
  if (err instanceof NitroSseError) {
    console.error(`[${err.code}] ${err.message}`, err.details);
  }
}
```

| Error Class                   | Error Code                             | Description                                                           |
| :---------------------------- | :------------------------------------- | :-------------------------------------------------------------------- |
| `NitroSseModuleNotFoundError` | `NATIVE_MODULE_NOT_FOUND`              | Native Nitro module binary is missing (iOS/Android only).             |
| `NitroSseValidationError`     | `INVALID_CONFIG` \| `INVALID_ARGUMENT` | Invalid argument or configuration parameter.                          |
| `NitroSseStateError`          | `INVALID_STATE`                        | Method invoked in an invalid state (e.g. `start()` before `setup()`). |
| `NitroSseDisposedError`       | `CLIENT_DISPOSED`                      | Method invoked on an already disposed client instance.                |

### HTTP Error Response Bodies (`event.data`)

When the server responds with an HTTP error (`statusCode >= 400`, including `401`/`403`/`408`/`429`/`503` and `4xx`/`5xx`), `error` events include the raw response body in `event.data` (up to **8192 UTF-8 bytes**, or `undefined` if the body is empty). `parsedData` is omitted on `error` events.

- `event.data` is attached to **both retryable and terminal** HTTP error events so apps using `onBeforeRequest` can inspect rejection payloads immediately. Do not treat `event.data` alone as a terminal failure—check `sse.getState()` (or `onStateChange`) for `'reconnecting'` vs `'failed'`.
- Payloads larger than 8192 UTF-8 bytes are truncated at the byte boundary, so always wrap `JSON.parse(event.data)` in `try/catch`.

```ts
sse.addEventListener('error', (event) => {
  if (event.statusCode === 403 && event.data) {
    try {
      const payload = JSON.parse(event.data);
      if (payload.code === 'input_rejected') {
        sse.stop(); // Stop immediately instead of retrying auth
        showAlert(payload.message);
      }
    } catch {
      // Body was non-JSON (e.g. HTML) or truncated at 8192 bytes
    }
  }
});
```

</details>

## Connection Lifecycle & Recovery

`failed` is a **terminal** state. The library does not reconnect on its own from `failed`, even when the network returns or the app comes back to the foreground. Your app must call `start()` or `restart()` (hook: `start` / `restart`) to begin a fresh cycle; both reset the auth retry counter on every platform.

**Common causes of `failed`:**

- HTTP `204`, or a `Content-Type` other than `text/event-stream`.
- Any 2xx status other than `200`.
- Any 4xx status except `401`, `403`, `408` and `429`.
- `401`/`403` when no `onBeforeRequest` is configured.
- `maxAuthRetries` exceeded, or `maxReconnectAttempts` exceeded.
- A parser limit exceeded.

**Retried automatically:** network errors, timeouts, `408`, `429` and `5xx`. For `429` and `503`, a `Retry-After` header is honored. Both `Retry-After` and the server's `retry:` field are capped by `maxRetryIntervalMs` (before jitter), so a server cannot postpone reconnects indefinitely.

```tsx
const { state, start } = useNitroSse({ url, onBeforeRequest });

useEffect(() => {
  if (state !== 'failed') return;
  refreshSession().then((ok) => ok && start());
}, [state, start]);
```

### `maxAuthRetries` semantics

| Rule                    | Behavior                                                                                                         |
| :---------------------- | :--------------------------------------------------------------------------------------------------------------- |
| No `onBeforeRequest`    | `401`/`403` fail immediately; `maxAuthRetries` is ignored.                                                       |
| Counting                | Counts **consecutive** auth failures. Total attempts = `1 + maxAuthRetries`; `0` fails on the first `401`/`403`. |
| Counter reset           | Resets to `0` when a connection opens, and on `start()` or `restart()`.                                          |
| Interceptor failures    | An error or timeout in `onBeforeRequest` also counts (`statusCode: -1`).                                         |
| Backoff & reconnect cap | Auth retries use the normal backoff and also count toward `maxReconnectAttempts` (`0` means no auth retry).      |

### Detecting dead connections (`readTimeoutMs`)

`readTimeoutMs` is the dead-connection detector. Any received data, including `:` comment lines, resets the timer. Set it to roughly **2–3×** your server's heartbeat interval (for a 15s heartbeat, `readTimeoutMs: 45000`). The default of `300000` ms can leave a half-open connection undetected for up to 5 minutes.

## Last-Event-ID

- Every `setup(config)` resets the stored ID to the first `Last-Event-ID` header in `config.headers` (matched case-insensitively). An empty value means no ID.
- `start()`, `stop()`, `restart()` and automatic reconnects keep the current ID.
- `setLastProcessedId(id)` called before the first `setup()` takes precedence over the header.
- **Hook (`useNitroSse`)**: you never call `setup()`. To resume on mount, pass `headers: { 'Last-Event-ID': savedId }`. `setLastProcessedId` only works once `isReady` is true (earlier calls only warn), and the id is not carried across client re-creation (any config change, or a removed header key).
- To rotate an auth token, use `updateHeaders` or `onBeforeRequest` rather than calling `setup()` again, which resets the ID.

## Differences from WHATWG EventSource

- Events with a name are delivered to both `message` listeners and listeners registered for that name. In a `message` handler, check `event.event` to avoid handling the same event twice. In the hook, `onMessage` also receives events routed to `events[name]`.
- Lifecycle names (`open`, `error`, `close`, `heartbeat`, `state`) share a namespace with custom event names. Use `event.type` to tell them apart. In the hook, a server `event: open|close|error|heartbeat` also reaches `onOpen`/`onClose`/`onError`/`onHeartbeat` (with `type: 'message'`); a server `event: state` never changes `state` or calls `onStateChange`.
- `408`, `429` and `5xx` responses are retried, instead of failing every non-200 response.
- POST requests, custom headers and `onBeforeRequest` are supported.

<details>
<summary><b>Mocking & Testing (Development Only)</b></summary>

Development-only mock stream simulation:

```ts
import { createNitroSse } from 'react-native-nitro-sse';

const sse = createNitroSse();

sse.setup({
  url: 'https://api.example.com/events',
  mock: __DEV__
    ? {
        mode: 'replace', // 'replace' = local mock, 'inject' = server + mocks
        loop: true,
        data: [
          { type: 'open', statusCode: 200 },
          { type: 'message', data: 'Hello' },
          { event: 'status', data: '{"ok":true}', delayMs: 500 },
        ],
      }
    : undefined,
});

sse.addEventListener('message', (e) => console.log('Message:', e.data));
sse.start();

// Programmatic event injection (development only)
sse.injectMockEvent({ type: 'message', data: 'Test' });
```

</details>

---

## License

MIT
