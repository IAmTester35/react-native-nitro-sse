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
- **Diagnostics**: Network inspection via DevTools and detailed connection metrics (`getStats()`).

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

Upgrading from 3.x? See [Migrating from 3.x to 4.0](#migrating-from-3x-to-40).

<details>
<summary><b>Compatibility Matrix</b></summary>

| react-native-nitro-sse | react-native-nitro-modules |
| :--------------------- | :------------------------- |
| **4.0.0+**             | **≥ 0.37.2**               |
| **3.0.0 - 3.3.1**      | **0.37.2**                 |
| **2.3.0 - 2.4.2**      | **0.35.9**                 |
| **2.2.0 - 2.2.3**      | **0.35.4**                 |
| **2.0.0 - 2.1.1**      | **0.35.2**                 |
| **1.0.0 - 1.6.2**      | **0.34.1 - 0.35.2**        |

</details>

---

## Usage

| Approach             | Primary Use Case                                     | Lifecycle                                    |
| :------------------- | :--------------------------------------------------- | :------------------------------------------- |
| **`useNitroSse`**    | React components & UI views                          | Automatic (bound to component mount/unmount) |
| **`createNitroSse`** | Stores (Zustand/Redux), background tasks, singletons | Explicit (`start`, `stop`, `dispose`)        |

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
  const { state } = useNitroSse<StreamEvents>({
    url: 'https://api.example.com/events',
    headers: { Authorization: 'Bearer TOKEN' },
    autoParseJSON: true,
    // Async interceptor called before initial connection & auto-reconnects
    onBeforeRequest: async () => {
      const token = await getFreshAuthToken();
      return { Authorization: `Bearer ${token}` };
    },
    // Unnamed events and 'event: message'
    onMessage: (e) => console.log(e.parsedData ?? e.data),
    onError: (e) => console.error(e.reason, e.message),
    // Strongly-typed named event types ('event: <name>')
    events: {
      user_joined: (e) => console.log('User joined:', e.parsedData?.username),
      price_update: (e) => console.log('Price update:', e.parsedData?.price),
    },
  });

  return <Text>Status: {state}</Text>;
}
```

<details>
<summary><b><code>useNitroSse</code> Options & Return Values</b></summary>

#### `UseNitroSseOptions`

Inherits all [`SseClientOptions`](#configuration-reference-sseclientoptions) options plus:

| Option          | Type                                                                      | Default | Description                                                                                                                                                      |
| :-------------- | :------------------------------------------------------------------------ | :------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `autoStart`     | `boolean`                                                                 | `true`  | Starts streaming on mount or when URL changes.                                                                                                                   |
| `events`        | `{ [K in keyof TEvents]?: (event: SseMessageEvent<TEvents[K]>) => void }` | —       | Strongly-typed handlers by server event name (`event: <name>`), including the names `open`, `error`, `close`, `heartbeat` and `state`.                           |
| `onMessage`     | `(event: SseMessageEvent<TMessage>) => void`                              | —       | Handler for unnamed events and `event: message`. Also receives named events with `namedEventDispatch: 'legacy'`.                                                 |
| `onError`       | `(event: SseErrorEvent) => void`                                          | —       | Handler for transport or connection errors.                                                                                                                      |
| `onOpen`        | `(event: SseOpenEvent) => void`                                           | —       | Handler for stream open events.                                                                                                                                  |
| `onClose`       | `(event: SseCloseEvent) => void`                                          | —       | Handler for stream close events (after `stop()`; a stream closed by the server reconnects instead).                                                              |
| `onHeartbeat`   | `(event: SseHeartbeatEvent) => void`                                      | —       | Handler for heartbeat ping comments (`:`). Heartbeats are sent to JS, `onBatch` included, only while this handler is given.                                      |
| `onStateChange` | `(state: SseState, reason?: SseEventReason) => void`                      | —       | Handler for connection state transitions. [`reason`](#reason-values) is set for `reconnecting` and `failed`; `reconnecting` is repeated when its reason changes. |

#### `UseNitroSseReturn`

| Property                 | Type                                        | Description                                                                                                                            |
| :----------------------- | :------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------- |
| `client`                 | `SseClient \| null`                         | Client instance (`null` before initialization, or when it could not be created).                                                       |
| `isReady`                | `boolean`                                   | True after initial mount and client initialization.                                                                                    |
| `state`                  | `SseState`                                  | `'idle' \| 'connecting' \| 'open' \| 'reconnecting' \| 'paused' \| 'closed' \| 'failed'`                                               |
| `reason`                 | `SseEventReason \| undefined`               | Why the stream entered the current `state` (`reconnecting` or `failed`); `undefined` otherwise. See [`reason` values](#reason-values). |
| `start()`                | `() => void`                                | Starts the stream.                                                                                                                     |
| `stop()`                 | `() => void`                                | Stops the stream.                                                                                                                      |
| `restart()`              | `() => void`                                | Restarts the handshake (see lifecycle notes).                                                                                          |
| `flush()`                | `() => void`                                | Immediately flushes buffered events.                                                                                                   |
| `setHeaders(headers)`    | `(headers: Record<string, string>) => void` | Replaces request headers from the next connection attempt, until the value of the `headers` option changes.                            |
| `setLastProcessedId(id)` | `(id: string) => void`                      | Sets `Last-Event-ID` for reconnects; lost if the client is re-created.                                                                 |
| `getStats()`             | `() => SseStats \| undefined`               | Returns connection metrics.                                                                                                            |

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

const sse = createNitroSse({
  url: 'https://api.example.com/events',
  headers: { Authorization: 'Bearer TOKEN' },
  autoParseJSON: true,
  // Dynamic header refresh for initial connection and auto-reconnects
  onBeforeRequest: async () => {
    const token = await getFreshAuthToken();
    return { Authorization: `Bearer ${token}` };
  },
});

// 'message' receives unnamed events; a named event reaches only its own listeners
sse.addEventListener('message', (e) => console.log(e.parsedData ?? e.data));
sse.addEventListener('user_joined', (e) => console.log('Joined:', e.data));
sse.addEventListener('error', (e) => console.error(e.reason, e.message));

// Connection controls
sse.start();

// Disposal
// sse.dispose();
```

The configuration is fixed for the lifetime of a client. To change the URL or an option, `dispose()` it and create a new one; headers can be replaced with `setHeaders()`.

---

## API & Configuration

<details>
<summary><b>Configuration Reference (<code>SseClientOptions</code>)</b></summary>

<a id="configuration-reference-sseclientoptions"></a>
<a id="configuration-reference-sseconfig"></a>

`SseClientOptions` is the configuration object accepted by `createNitroSse()` and `useNitroSse()`. It extends the native data struct `SseConfig` with JS-only options (the last four rows):

| Parameter               | Type                                    | Default    | Description                                                                                                                                                                                                                                                            |
| :---------------------- | :-------------------------------------- | :--------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`                   | `string`                                | —          | **Required**. Target SSE endpoint URL.                                                                                                                                                                                                                                 |
| `method`                | `'get' \| 'post'`                       | `'get'`    | HTTP method.                                                                                                                                                                                                                                                           |
| `headers`               | `Record<string, string>`                | `{}`       | Request headers. A `Last-Event-ID` entry is the initial event ID; see [Last-Event-ID](#last-event-id).                                                                                                                                                                 |
| `body`                  | `string`                                | —          | Body for POST requests.                                                                                                                                                                                                                                                |
| `backgroundExecution`   | `boolean`                               | `false`    | Keeps the stream open while the app is in background, instead of pausing it. On iOS only for the limited time the OS grants, then it pauses; on Android the library does not pause it. No effect on Web.                                                               |
| `batchingIntervalMs`    | `number`                                | `0`        | Batching delay in ms (`0` dispatches immediately).                                                                                                                                                                                                                     |
| `maxBufferSize`         | `number`                                | `1000`     | Max buffer size before forcing event dispatch.                                                                                                                                                                                                                         |
| `connectionTimeoutMs`   | `number`                                | `15000`    | Max wait in ms for the server's response (iOS, Web). On Android it covers only the TCP connect; the TLS handshake and the wait for the response are limited by `readTimeoutMs`.                                                                                        |
| `readTimeoutMs`         | `number`                                | `300000`   | Inactivity timeout in ms before reconnecting. Set to 2–3× the server heartbeat interval; see [Connection Lifecycle](#connection-lifecycle--recovery).                                                                                                                  |
| `retryIntervalMs`       | `number`                                | `1000`     | Base reconnect delay in ms. All platforms enforce a `1000ms` minimum effective floor (including server `retry:` directives).                                                                                                                                           |
| `maxRetryIntervalMs`    | `number`                                | `30000`    | Maximum reconnect delay in ms before jitter; also caps server `retry:` and `Retry-After`.                                                                                                                                                                              |
| `jitterFactor`          | `number`                                | `0.5`      | Jitter factor applied to reconnect delay (`0.0` to `1.0`).                                                                                                                                                                                                             |
| `maxReconnectAttempts`  | `number`                                | `-1`       | Max reconnect retries (`-1` = infinite, `0` = disabled).                                                                                                                                                                                                               |
| `maxAuthRetries`        | `number`                                | `3`        | Max consecutive 401/403 retries with `onBeforeRequest`; see [semantics](#maxauthretries-semantics).                                                                                                                                                                    |
| `monitorNetwork`        | `boolean`                               | `true`     | Automatically pauses/resumes on network changes.                                                                                                                                                                                                                       |
| `minStableConnectionMs` | `number`                                | `10000`    | Min time in ms a session must stay open to reset backoff and the attempt counter (a received event also does; comments do not). `0` = reset on every open.                                                                                                             |
| `onBeforeRequest`       | `() => Promise<Record<string, string>>` | —          | Async hook to refresh headers prior to connection attempts.                                                                                                                                                                                                            |
| `onBatch`               | `(events: SseEvent[]) => void`          | —          | Receives every batch before per-event listeners run: all event types except `close` (look for a `state` event with `state: 'closed'`). `heartbeat` events are included only while a `heartbeat` listener is registered.                                                |
| `autoParseJSON`         | `boolean`                               | `false`    | Parses `data` with `JSON.parse` into `parsedData` (any JSON root; `undefined` when not valid JSON).                                                                                                                                                                    |
| `namedEventDispatch`    | `'whatwg' \| 'legacy'`                  | `'whatwg'` | How `event: <name>` messages are delivered. `'whatwg'`: only to `<name>` listeners. `'legacy'`: to `message` and `<name>` listeners, as in 3.x, except the [reserved names](#differences-from-whatwg-eventsource). `'legacy'` is deprecated and will be removed in v5. |

</details>

<details>
<summary><b>Client Methods Reference (<code>SseClient</code>)</b></summary>

- **`start()`**: Initiates the connection. If called during reconnection backoff, immediately retries.
- **`stop()`**: Disconnects the stream without disposing the instance.
- **`restart()`**: Reconnects with a fresh connection handshake. Resets the auth retry counter, so it can be used to recover from `failed` (see [Connection Lifecycle & Recovery](#connection-lifecycle--recovery)).
- **`flush()`**: Flushes pending events in the buffer immediately.
- **`getState()`**: Returns current `SseState`.
- **`getStats()`**: Returns comprehensive connection metrics across transport (`rawBytesReceived`, `decompressedBytesReceived`, `totalBytesReceived`, `chunksReceived`, `lastStatusCode`), parser (`totalEventsReceived`, `commentsReceived`, `linesParsed`, `parseErrors`, `serverRetryDelayMs`), latency (`connectedAt`, `timeToFirstByteMs`, `lastEventTime`, `lastHeartbeatTime`, `maxEventGapMs`), buffer (`eventsBuffered`, `peakBufferedEvents`, `bufferFlushCount`, `bufferOverflowCount`), and diagnostics/lifecycle (`connectionAttempts`, `reconnectCount`, `lastReconnectDelayMs`, `disconnectReason`, `lastErrorTime`, `lastErrorCode`).
- **`setHeaders(headers)`**: Replaces the static request headers without closing the connection; applies from the next connection attempt. Headers returned by `onBeforeRequest` are still merged on top; header names are matched case-insensitively, so `Authorization` from `onBeforeRequest` replaces a static `authorization`. A `Last-Event-ID` key has no effect: use `setLastProcessedId()`.
- **`setLastProcessedId(id)`**: Sets the event ID to send in `Last-Event-ID` from the next connection attempt; see [Last-Event-ID](#last-event-id).
- **`addEventListener(type, listener)`**: Subscribes to a lifecycle event (`'open'`, `'close'`, `'error'`, `'heartbeat'`, `'state'`), to unnamed server events (`'message'`), or to a custom server event name.
- **`removeEventListener(type, listener)`**: Unsubscribes a specific listener.
- **`removeAllEventListeners(type?)`**: Unregisters all listeners (or listeners for a given event type).
- **`dispose()`**: Closes connection and releases native resources. Idempotent and safe to call multiple times.
- **`isDisposed`**: Read-only property; true after `dispose()`.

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

| Error Class                   | Error Code                             | Description                                               |
| :---------------------------- | :------------------------------------- | :-------------------------------------------------------- |
| `NitroSseModuleNotFoundError` | `NATIVE_MODULE_NOT_FOUND`              | Native Nitro module binary is missing (iOS/Android only). |
| `NitroSseValidationError`     | `INVALID_CONFIG` \| `INVALID_ARGUMENT` | Invalid argument or configuration parameter.              |
| `NitroSseDisposedError`       | `CLIENT_DISPOSED`                      | Method invoked on an already disposed client instance.    |

### HTTP Error Response Bodies (`event.data`)

When the server responds with an HTTP error (`statusCode >= 400`, including `401`/`403`/`408`/`429`/`503` and `4xx`/`5xx`), `error` events include the raw response body in `event.data` (up to **8192 UTF-8 bytes**, or `undefined` if the body is empty). `error` events have no `parsedData`, and no `statusCode` when no HTTP response was received.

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
- Any 2xx status other than `200`, or a 3xx response that is not followed (for example `304`).
- Any 4xx status except `401`, `403`, `408` and `429`.
- `401`/`403` when no `onBeforeRequest` is configured.
- `maxAuthRetries` exceeded, or `maxReconnectAttempts` exceeded.
- A parser limit exceeded.
- An invalid URL or request, or (hook) options the client could not be created from.

**Retried automatically:** network errors, timeouts, `408`, `429`, `5xx`, and streams closed by the server. For `429` and `503`, a `Retry-After` header is honored. Both `Retry-After` and the server's `retry:` field are capped by `maxRetryIntervalMs` (before jitter), so a server cannot postpone reconnects indefinitely. Backoff and the reconnect-attempt counter reset once a session receives an event or stays open for `minStableConnectionMs`; a server that accepts and immediately closes is backed off like an error. A server `retry:` value is the base of that backoff: `retry: 5000` gives 5000, 10000, 20000 ms (before jitter, capped by `maxRetryIntervalMs`) while sessions stay unstable.

**State between automatic attempts** depends on the platform. When an attempt starts, Web reports `connecting` at once, iOS reports it after `onBeforeRequest` (if set) resolves, and Android does not report it: the state stays `reconnecting` until the stream opens or the client gives up. Do not write code that depends on seeing `connecting` between `reconnecting` and `open`.

```tsx
const { state, start } = useNitroSse({ url, onBeforeRequest });

useEffect(() => {
  if (state !== 'failed') return;
  refreshSession().then((ok) => ok && start());
}, [state, start]);
```

### `reason` values

`error` events, and `state` events whose state is `reconnecting` or `failed`, carry a `reason`. The hook also returns the `reason` of the current `state`. It is `undefined` in every other case, including `restart()`. A `reconnecting` state event is repeated when its reason changes.

| `reason`                 | Meaning                                                                                                                                                                                                                                             | Next state                                                            |
| :----------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------- |
| `connect_timeout`        | Timed out before the stream opened: no response within `connectionTimeoutMs`. On Android that limit covers only the TCP connect; the TLS handshake and the wait for the response are limited by `readTimeoutMs`, and also report `connect_timeout`. | `reconnecting`                                                        |
| `read_timeout`           | No data for `readTimeoutMs` on an open stream.                                                                                                                                                                                                      | `reconnecting`                                                        |
| `network_error`          | Transport failure, before or after the stream opened.                                                                                                                                                                                               | `reconnecting`                                                        |
| `http_error`             | HTTP error status other than `401`/`403`.                                                                                                                                                                                                           | `reconnecting` for `408`, `429` and `5xx`; `failed` for any other 4xx |
| `auth_error`             | `401`/`403`.                                                                                                                                                                                                                                        | `reconnecting` with `onBeforeRequest`; `failed` without it            |
| `auth_limit`             | `maxAuthRetries` exhausted, by `401`/`403` or by `onBeforeRequest` failures.                                                                                                                                                                        | `failed`                                                              |
| `interceptor_error`      | `onBeforeRequest` threw or timed out, with retries left.                                                                                                                                                                                            | `reconnecting`                                                        |
| `invalid_config`         | Invalid URL, or the request could not be built. In the hook, also a client that could not be created (invalid options, native module missing): fix the cause, `start()` cannot recover it.                                                          | `failed`                                                              |
| `invalid_response`       | `204`, any other 2xx except `200`, a 3xx that is not followed, a wrong `Content-Type`, or (Web) a response without a body.                                                                                                                          | `failed`                                                              |
| `parser_error`           | A parser limit was exceeded.                                                                                                                                                                                                                        | `failed`                                                              |
| `max_reconnect_attempts` | `maxReconnectAttempts` reached.                                                                                                                                                                                                                     | `failed`                                                              |
| `server_closed`          | The server closed the stream cleanly. The only reason without an `error` event.                                                                                                                                                                     | `reconnecting`                                                        |

### `maxAuthRetries` semantics

| Rule                    | Behavior                                                                                                                                                                         |
| :---------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No `onBeforeRequest`    | `401`/`403` fail immediately; `maxAuthRetries` is ignored.                                                                                                                       |
| Counting                | Counts **consecutive** auth failures. Total attempts = `1 + maxAuthRetries`; `0` fails on the first `401`/`403`. The last failure is reported once, with `reason: 'auth_limit'`. |
| Counter reset           | Resets to `0` when a connection opens, and on `start()` or `restart()`.                                                                                                          |
| Interceptor failures    | An error or timeout in `onBeforeRequest` also counts (`reason: 'interceptor_error'`, no `statusCode`).                                                                           |
| Backoff & reconnect cap | Auth retries use the normal backoff and also count toward `maxReconnectAttempts` (`0` means no auth retry).                                                                      |
| `403` handling          | Retried like `401` when `onBeforeRequest` is set (new credentials may succeed). To stop on a real denial, inspect `event.data` in an `error` listener and call `stop()`.         |

### Detecting dead connections (`readTimeoutMs`)

`readTimeoutMs` is the dead-connection detector. Any received data, including `:` comment lines, resets the timer. Set it to roughly **2–3×** your server's heartbeat interval (for a 15s heartbeat, `readTimeoutMs: 45000`). The default of `300000` ms can leave a half-open connection undetected for up to 5 minutes.

## Last-Event-ID

- A client starts from the first `Last-Event-ID` header in its options (matched case-insensitively; an empty value means no ID), then follows the IDs the server sends. `start()`, `stop()`, `restart()` and automatic reconnects keep the current ID.
- `setLastProcessedId(id)` overrides it from the next connection attempt. In the hook it only works once `isReady` is true (earlier calls only warn); to resume on mount, pass `headers: { 'Last-Event-ID': savedId }`.
- **Hook (`useNitroSse`)**: the ID is lost when the client is re-created, which happens when `autoStart` or any connection option other than `headers` changes, or when `onBeforeRequest` or `onBatch` is added or removed. Changing `headers` keeps the client and the ID, so it is safe for rotating a token (as is `onBeforeRequest`).
- `event.id` is the last ID seen, so an event without an `id:` field carries the previous one. When a connection starts with an ID (after a reconnect, or from the options), iOS and Web report that ID; on Android `event.id` is `undefined` until the server sends one on that connection (the `Last-Event-ID` header is still sent).

## Differences from WHATWG EventSource

- Server events named `open`/`error`/`close`/`heartbeat`/`state` are delivered to `message` listeners (hook: `events[name]`), not to lifecycle listeners.
- Whitespace around an event name is ignored when choosing listeners: `event: price ` reaches `price` listeners (hook: `events.price`), and a name that is only whitespace counts as unnamed. `event.event` keeps the name as the server sent it.
- `408`, `429` and `5xx` responses are retried, instead of failing every non-200 response.
- POST requests, custom headers and `onBeforeRequest` are supported.

## Local test server

A minimal SSE server for development and tests:

```js
// server.mjs — run with: node server.mjs
import http from 'node:http';

http
  .createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
    });
    let id = 0;
    const timer = setInterval(() => {
      res.write(`id: ${++id}\ndata: ${JSON.stringify({ tick: id })}\n\n`);
    }, 1000);
    req.on('close', () => clearInterval(timer));
  })
  .listen(33333);
```

On the Android emulator use `http://10.0.2.2:33333`; a browser page on another origin also needs CORS headers, including `Access-Control-Allow-Headers: Cache-Control, Last-Event-ID`. [`example/script/sse-server.mjs`](example/script/sse-server.mjs) has ready-made scenarios for `401`, `204`, `429` with `Retry-After`, named events and gzip; its CORS headers also cover the Web driver, except that a page on another origin cannot read `Retry-After`.

## Migrating from 3.x to 4.0

### Client creation

`createNitroSse(options)` takes the configuration, and `setup()` is gone. Its second argument is now the `onBatch` option. To change the URL or options, dispose the client and create a new one. `NitroSseStateError` is removed.

```ts
// 3.x
const sse = createNitroSse();
sse.setup({ url }, (events) => handleBatch(events));

// 4.0
const sse = createNitroSse({ url, onBatch: (events) => handleBatch(events) });
```

### `isConnected`

Removed from the hook and the client. Derive it from `state` (client: `getState()`).

```ts
// 3.x
const { isConnected } = useNitroSse({ url });

// 4.0
const { state } = useNitroSse({ url });
const isActive =
  state === 'connecting' || state === 'open' || state === 'reconnecting';
```

### Headers

`setHeaders()` replaces the whole header set, where `updateHeaders()` merged into it: pass every header you want to keep. In the hook, removing a key from `headers` no longer re-creates the client or reconnects. The hook's `setHeaders()` stays in effect, also for a client the hook re-creates, until the value of the `headers` option changes.

```ts
// 3.x
sse.updateHeaders({ Authorization: 'Bearer NEW' });

// 4.0
sse.setHeaders({ 'X-App': 'demo', 'Authorization': 'Bearer NEW' });
```

### `autoParseJSON`

`parsedData` is now exactly `JSON.parse(data)` on every platform, for any JSON root, and is typed `unknown` until you give it a type.

```ts
// 3.x
sse.addEventListener('price', (e) => show(e.parsedData?.amount));

// 4.0
sse.addEventListener<{ amount: number }>('price', (e) =>
  show(e.parsedData?.amount)
);
```

### Event types

`SseEvent` is a union: narrow by `type` before reading other fields. `statusCode` exists only on `open` events and on `error` events that come from an HTTP response (no more `-1`, `200` on messages, or iOS transport codes). An event has only the fields of its kind on every platform, so `'statusCode' in e` and `Object.keys(e)` give the same answer on iOS, Android and Web. The `close` event is just `{ type: 'close' }`.

`statusCode === -1` marked an error raised before any request was sent: a failing `onBeforeRequest` (iOS, Web), an invalid URL (iOS), or a client that `useNitroSse` could not create. Those errors now have no `statusCode` and are told apart by `reason`. Do not replace the test with `statusCode === undefined`: that is also true for network errors, timeouts and every other error without an HTTP response, which did not have `-1` in 3.x.

```ts
// 3.x
sse.addEventListener('error', (e) => {
  if (e.statusCode === -1) handleNoRequest();
});

// 4.0
sse.addEventListener('error', (e) => {
  const noRequest =
    e.reason === 'interceptor_error' ||
    e.reason === 'invalid_config' ||
    // auth_limit also ends a run of 401/403 responses; those carry the status
    (e.reason === 'auth_limit' && e.statusCode === undefined);
  if (noRequest) handleNoRequest();
});
```

### Mock streaming

The `mock` option and `injectMockEvent()` are gone, and passing `mock` throws `NitroSseValidationError`. Point `url` at a [local test server](#local-test-server).

```ts
// 3.x
sse.setup({ url, mock: { mode: 'replace', data: [{ data: 'Hello' }] } });

// 4.0
const sse = createNitroSse({ url: 'http://localhost:33333/events' });
```

### Named events

`event: <name>` messages reach only `<name>` listeners (hook: `events[name]`). `message` listeners and `onMessage` no longer see them.

```ts
// 3.x
sse.addEventListener('message', (e) => {
  if (e.event === 'price') updatePrice(e.data);
});

// 4.0
sse.addEventListener('price', (e) => updatePrice(e.data));
```

In development, a warning is logged once for each event name that nothing handles. **An app that sets `onBatch` gets no such warning**, so check your `message` listeners and `onMessage` for named events yourself. To migrate later, set `namedEventDispatch: 'legacy'` (deprecated, removed in v5).

### Lifecycle listeners

`open`, `error`, `close`, `heartbeat` and `state` listeners, and the matching hook callbacks, no longer receive server events that use those names, with `namedEventDispatch: 'legacy'` too. On the client such events reach `message` listeners; in the hook, `events[name]`.

```ts
// 3.x
sse.addEventListener('error', (e) => {
  if (e.type === 'message') handleServerError(e.data);
});

// 4.0
sse.addEventListener('message', (e) => {
  if (e.event === 'error') handleServerError(e.data);
});
```

### Heartbeats

Heartbeats are sent to JS only while a `heartbeat` listener (hook: `onHeartbeat`) is registered. If you read them from the batch callback, register one. `readTimeoutMs` and `getStats()` count them either way.

```ts
// 3.x
sse.setup({ url }, (events) => handleBatch(events));

// 4.0
const sse = createNitroSse({ url, onBatch: (events) => handleBatch(events) });
sse.addEventListener('heartbeat', () => {});
```

### `stale` state

Removed: a timeout goes straight to `reconnecting`. Read [`reason`](#reason-values) instead.

```ts
// 3.x
sse.addEventListener('state', (e) => {
  if (e.state === 'stale') showSlowNetwork();
});

// 4.0
sse.addEventListener('state', (e) => {
  if (e.reason === 'read_timeout' || e.reason === 'connect_timeout') {
    showSlowNetwork();
  }
});
```

### Reconnect backoff

Backoff and the `maxReconnectAttempts` counter no longer reset as soon as the connection opens: the session must receive an event or stay open for `minStableConnectionMs`. Keep the default unless you depend on the 3.x timing.

```ts
// 3.x
sse.setup({ url, maxReconnectAttempts: 5 });

// 4.0 (3.x timing)
const sse = createNitroSse({
  url,
  maxReconnectAttempts: 5,
  minStableConnectionMs: 0,
});
```

### Redirects (iOS/Android)

A 3xx response that is not followed (for example `304`) ends in `failed` instead of reconnecting indefinitely. Recover with `start()` if your server can return one.

```ts
// 3.x
sse.start(); // kept reconnecting by itself

// 4.0
sse.addEventListener('state', (e) => {
  if (e.state === 'failed' && e.reason === 'invalid_response') askToRetry();
});
```

### Auth limit (Web)

When `onBeforeRequest` failures exhaust `maxAuthRetries`, Web emits one `error` event, as iOS and Android do, not an interceptor error followed by the limit error.

```ts
// 3.x
sse.addEventListener('error', (e) => {
  if (e.message?.startsWith('Auth retry limit')) signOut();
});

// 4.0
sse.addEventListener('error', (e) => {
  if (e.reason === 'auth_limit') signOut();
});
```

### Unnamed events and missing IDs (iOS)

As on Android and Web, `event` is `undefined` for an unnamed event, and `id` is `undefined` when there is no ID to report (see [Last-Event-ID](#last-event-id)). They were `'message'` and `''`.

```ts
// 3.x
sse.addEventListener('message', (e) => {
  if (e.event === 'message' && e.id !== '') saveId(e.id);
});

// 4.0
sse.addEventListener('message', (e) => {
  const isDefault = !e.event || e.event === 'message';
  if (isDefault && e.id !== undefined) saveId(e.id);
});
```

> **Exports and peer dependency**: `NitroSseClient`, `FetchSseDriver`, `validateConfig`, `sanitizeHeaders`, `warnInsecureCredentials` and `safeSerializeConfig` are no longer exported; use `createNitroSse()` or `useNitroSse()`. `react-native-nitro-modules` must be 0.37.2 or later.

---

## License

MIT
