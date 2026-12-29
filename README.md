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

Android requires API level 24 (Android 7.0) or higher.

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
    onBeforeRequest: async ({ lastStatusCode }) => {
      // After a 401 the cached token is no longer valid, whatever its expiry says
      const token = await getAuthToken({
        forceRefresh: lastStatusCode === 401,
      });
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

| Option          | Type                                                                      | Default | Description                                                                                                                                     |
| :-------------- | :------------------------------------------------------------------------ | :------ | :---------------------------------------------------------------------------------------------------------------------------------------------- |
| `autoStart`     | `boolean`                                                                 | `true`  | Starts streaming on mount or when URL changes.                                                                                                  |
| `events`        | `{ [K in keyof TEvents]?: (event: SseMessageEvent<TEvents[K]>) => void }` | —       | Typed handlers for named server events (`event: <name>`), including `open`, `error`, `close`, `heartbeat`, and `state`.                         |
| `onMessage`     | `(event: SseMessageEvent<TMessage>) => void`                              | —       | Handler for unnamed events and `event: message`.                                                                                                |
| `onError`       | `(event: SseErrorEvent) => void`                                          | —       | Handler for transport or connection errors.                                                                                                     |
| `onOpen`        | `(event: SseOpenEvent) => void`                                           | —       | Handler for stream open events.                                                                                                                 |
| `onClose`       | `(event: SseCloseEvent) => void`                                          | —       | Handler for stream close events after `stop()` (server-closed streams reconnect instead).                                                       |
| `onHeartbeat`   | `(event: SseHeartbeatEvent) => void`                                      | —       | Handler for heartbeat comments (`:`). Heartbeats are forwarded to JS (including `onBatch`) only when this handler is set.                       |
| `onStateChange` | `(state: SseState, reason?: SseEventReason) => void`                      | —       | Handler for state changes. [`reason`](#reason-values) is set for `reconnecting` and `failed`; `reconnecting` repeats for every scheduled retry. |

#### `UseNitroSseReturn`

| Property                 | Type                                        | Description                                                                                                               |
| :----------------------- | :------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------ |
| `client`                 | `SseClient \| null`                         | Client instance (`null` before mount or if creation failed).                                                              |
| `isReady`                | `boolean`                                   | `true` once the client is initialized.                                                                                    |
| `state`                  | `SseState`                                  | `'idle' \| 'connecting' \| 'open' \| 'reconnecting' \| 'paused' \| 'closed' \| 'failed'`                                  |
| `reason`                 | `SseEventReason \| undefined`               | Reason for the current `reconnecting` or `failed` state; `undefined` otherwise. See [`reason` values](#reason-values).    |
| `retryDelayMs`           | `number \| undefined`                       | Delay in ms before the retry scheduled last; `undefined` when none is scheduled. See [retry countdown](#retry-countdown). |
| `attempt`                | `number \| undefined`                       | Number of the retry scheduled last, from `1`; `undefined` when none is scheduled.                                         |
| `start()`                | `() => void`                                | Starts the stream.                                                                                                        |
| `stop()`                 | `() => void`                                | Stops the stream.                                                                                                         |
| `restart()`              | `() => void`                                | Restarts the connection (see lifecycle notes).                                                                            |
| `flush()`                | `() => void`                                | Flushes buffered events immediately.                                                                                      |
| `setHeaders(headers)`    | `(headers: Record<string, string>) => void` | Replaces static request headers from the next connection attempt until the `headers` option changes.                      |
| `setLastProcessedId(id)` | `(id: string) => void`                      | Sets `Last-Event-ID` for future reconnects; resets if the client is recreated.                                            |
| `getStats()`             | `() => SseStats \| undefined`               | Returns connection metrics.                                                                                               |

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
  onBeforeRequest: async ({ lastStatusCode }) => {
    // After a 401 the cached token is no longer valid, whatever its expiry says
    const token = await getAuthToken({ forceRefresh: lastStatusCode === 401 });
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

Options are fixed for a client's lifetime. To change the URL or options, call `dispose()` and create a new client. To update headers, call `setHeaders()`.

---

## API & Configuration

<details>
<summary><b>Configuration Reference (<code>SseClientOptions</code>)</b></summary>

<a id="configuration-reference-sseclientoptions"></a>
<a id="configuration-reference-sseconfig"></a>

`SseClientOptions` is accepted by `createNitroSse()` and `useNitroSse()`. It extends the native `SseConfig` struct with four JS-only options (the last four rows):

| Parameter               | Type                                                                    | Default         | Description                                                                                                                                                                                                            |
| :---------------------- | :---------------------------------------------------------------------- | :-------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`                   | `string`                                                                | —               | **Required**. Target SSE endpoint URL.                                                                                                                                                                                 |
| `method`                | `'get' \| 'post'`                                                       | `'get'`         | HTTP method.                                                                                                                                                                                                           |
| `headers`               | `Record<string, string>`                                                | `{}`            | Request headers. A `Last-Event-ID` entry sets the initial event ID; see [Last-Event-ID](#last-event-id).                                                                                                               |
| `body`                  | `string`                                                                | —               | Body for POST requests; ignored for GET. Sent as `application/json` unless `headers` sets a `Content-Type`.                                                                                                            |
| `backgroundExecution`   | `boolean`                                                               | `false`         | Keeps the stream open in the background instead of pausing. On iOS, stays open for the OS-granted window before pausing; on Android, never pauses automatically. No effect on Web.                                     |
| `batchingIntervalMs`    | `number`                                                                | `0`             | Batching delay in ms (`0` dispatches immediately).                                                                                                                                                                     |
| `maxBufferSize`         | `number`                                                                | `1000`          | Max buffered events before forcing a flush.                                                                                                                                                                            |
| `connectionTimeoutMs`   | `number`                                                                | `15000`         | Max wait in ms for the initial response (iOS, Web). On Android, covers only TCP connect; TLS handshake and response wait use `readTimeoutMs`. Also limits `onBeforeRequest`, separately. `0` means no limit.           |
| `readTimeoutMs`         | `number`                                                                | `300000`        | Idle timeout in ms before reconnecting. Set to 2–3× your server's heartbeat interval; see [Connection Lifecycle](#connection-lifecycle--recovery).                                                                     |
| `retryIntervalMs`       | `number`                                                                | `1000`          | Base reconnect delay in ms. All platforms enforce a `1000ms` minimum floor (including server `retry:` directives).                                                                                                     |
| `maxRetryIntervalMs`    | `number`                                                                | `30000`         | Max reconnect delay in ms before jitter; also caps server `retry:` and `Retry-After`.                                                                                                                                  |
| `jitterFactor`          | `number`                                                                | `0.5`           | Jitter factor for reconnect delays (`0.0` to `1.0`).                                                                                                                                                                   |
| `maxReconnectAttempts`  | `number`                                                                | `-1`            | Max reconnect attempts (`-1` = infinite, `0` = disabled).                                                                                                                                                              |
| `maxAuthRetries`        | `number`                                                                | `3`             | Max consecutive 401/403 retries with `onBeforeRequest`; see [semantics](#maxauthretries-semantics).                                                                                                                    |
| `monitorNetwork`        | `boolean`                                                               | `true`          | Automatically pauses and resumes on network changes.                                                                                                                                                                   |
| `minStableConnectionMs` | `number`                                                                | `10000`         | Time in ms a session must stay open (or receive a message) before resetting backoff and the attempt counter. Comments do not count. `0` resets on every open.                                                          |
| `onBeforeRequest`       | `(context: SseBeforeRequestContext) => Promise<Record<string, string>>` | —               | Async hook to supply fresh headers before each connection attempt; see [request context](#request-context).                                                                                                            |
| `credentials`           | `'omit' \| 'same-origin' \| 'include'`                                  | `'same-origin'` | Web only: whether cookies are sent. `'include'` also sends them to another origin, which must answer with `Access-Control-Allow-Credentials: true` and the exact allowed origin (not `*`). Ignored on iOS and Android. |
| `onBatch`               | `(events: SseEvent[]) => void`                                          | —               | Receives each batch before per-event listeners run: all event types except `close` (check for `state: 'closed'` instead). Includes `heartbeat` only when a `heartbeat` listener is registered.                         |
| `autoParseJSON`         | `boolean`                                                               | `false`         | Parses `data` with `JSON.parse` into `parsedData` (supports any JSON root; `undefined` on invalid JSON).                                                                                                               |

Time options in ms are limited to `2147483647` (about 24.8 days), the longest delay a timer supports.

</details>

<details>
<summary><b>Client Methods Reference (<code>SseClient</code>)</b></summary>

- **`start()`**: Initiates the connection. If called during reconnection backoff, immediately retries.
- **`stop()`**: Disconnects the stream without disposing the instance.
- **`restart()`**: Reconnects with a fresh connection handshake. Resets the auth retry counter, so it can be used to recover from `failed` (see [Connection Lifecycle & Recovery](#connection-lifecycle--recovery)).
- **`flush()`**: Flushes pending events in the buffer immediately.
- **`getState()`**: Returns current `SseState`.
- **`getStats()`**: Returns comprehensive connection metrics across transport (`rawBytesReceived`, `decompressedBytesReceived`, `totalBytesReceived`, `chunksReceived`, `lastStatusCode`), parser (`totalEventsReceived`, `commentsReceived`, `linesParsed`, `parseErrors`, `serverRetryDelayMs`), latency (`connectedAt`, `timeToFirstByteMs`, `lastEventTime`, `lastHeartbeatTime`, `maxEventGapMs`), buffer (`eventsBuffered`, `peakBufferedEvents`, `bufferFlushCount`, `bufferOverflowCount`), and diagnostics/lifecycle (`connectionAttempts`, `reconnectCount`, `lastReconnectDelayMs`, `disconnectReason`, `lastErrorTime`, `lastErrorCode`).
- **`setHeaders(headers)`**: Replaces static request headers without closing the stream; takes effect on the next connection attempt. `onBeforeRequest` headers are merged on top case-insensitively (e.g. `Authorization` replaces `authorization`). `Last-Event-ID` is ignored here—use `setLastProcessedId()`.
- **`setLastProcessedId(id)`**: Sets `Last-Event-ID` for the next connection attempt; see [Last-Event-ID](#last-event-id).
- **`addEventListener(type, listener)`**: Listens for a lifecycle event (`'open'`, `'close'`, `'error'`, `'heartbeat'`, `'state'`), unnamed server events (`'message'`), or a named server event. Returns a function that removes the listener (a no-op after `dispose()`).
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

`failed` is a **terminal** state. The library will not auto-reconnect from `failed`, even on network or foreground changes. Call `start()` or `restart()` to begin a fresh cycle; both reset the auth retry counter on all platforms.

**Common causes of `failed`:**

- HTTP `204`, or a `Content-Type` other than `text/event-stream`.
- Any non-`200` 2xx status, or an unfollowed 3xx status (e.g. `304`).
- Any 4xx status except `401`, `403`, `408`, and `429`.
- `401`/`403` without `onBeforeRequest`.
- `maxAuthRetries` or `maxReconnectAttempts` exceeded.
- Parser limit exceeded.
- Invalid URL or request (or in the hook, options that fail client creation).

**Retried automatically:** network errors, timeouts, `408`, `429`, `5xx`, and server-closed streams. `Retry-After` is honored for `429` and `503`. Both `Retry-After` and server `retry:` values are capped by `maxRetryIntervalMs` (before jitter). Backoff and `maxReconnectAttempts` reset only after a session receives a message or stays open for `minStableConnectionMs`; sessions that close immediately are backed off like errors, using the server's `retry:` delay as the base (e.g. `retry: 5000` → 5s, 10s, 20s before jitter, capped by `maxRetryIntervalMs`).

**State between automatic attempts** stays `reconnecting` on iOS, Android, and Web until the stream opens or fails, repeating `reconnecting` only when `reason` changes. Calling `start()` while `reconnecting` ("Retry Now") switches to `connecting`.

```tsx
const { state, start } = useNitroSse({ url, onBeforeRequest });

useEffect(() => {
  if (state !== 'failed') return;
  refreshSession().then((ok) => ok && start());
}, [state, start]);
```

### `reason` values

`error` events and `reconnecting`/`failed` state events include a `reason` (also returned by `useNitroSse`). It is `undefined` for all other states and on `restart()`. A `reconnecting` state event repeats for every scheduled retry, and when `restart()` replaces one.

| `reason`                 | Meaning                                                                                                                                                    | Next state                                                     |
| :----------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------- |
| `connect_timeout`        | Timed out before the stream opened (`connectionTimeoutMs`; on Android, TCP connect uses `connectionTimeoutMs` and TLS/response wait uses `readTimeoutMs`). | `reconnecting`                                                 |
| `read_timeout`           | No data received for `readTimeoutMs` on an open stream.                                                                                                    | `reconnecting`                                                 |
| `network_error`          | Transport failure before or after the stream opened.                                                                                                       | `reconnecting`                                                 |
| `http_error`             | HTTP error status other than `401`/`403`.                                                                                                                  | `reconnecting` for `408`, `429`, `5xx`; `failed` for other 4xx |
| `auth_error`             | HTTP `401`/`403`.                                                                                                                                          | `reconnecting` with `onBeforeRequest`; `failed` without it     |
| `auth_limit`             | `maxAuthRetries` exhausted (from `401`/`403` or `onBeforeRequest` failures).                                                                               | `failed`                                                       |
| `interceptor_error`      | `onBeforeRequest` threw or timed out, with retries remaining.                                                                                              | `reconnecting`                                                 |
| `invalid_config`         | Invalid URL or request. In the hook, also failed client creation (invalid options or missing native module)—fix the config; `start()` cannot recover.      | `failed`                                                       |
| `invalid_response`       | `204`, non-`200` 2xx, unfollowed 3xx, wrong `Content-Type`, or (Web) missing response body.                                                                | `failed`                                                       |
| `parser_error`           | Parser limit exceeded.                                                                                                                                     | `failed`                                                       |
| `max_reconnect_attempts` | `maxReconnectAttempts` reached.                                                                                                                            | `failed`                                                       |
| `server_closed`          | Server closed the stream cleanly (the only reason without an `error` event).                                                                               | `reconnecting`                                                 |

### Retry countdown

The `reconnecting` state event of a scheduled retry includes `retryDelayMs` (the actual delay, after jitter, `retry:`, and `Retry-After`) and `attempt` (from `1`; a [stable session](#connection-lifecycle--recovery) starts it again). Both are absent when the client reconnects at once, as after `restart()`. `useNitroSse` returns them too:

```tsx
const { attempt, retryDelayMs } = useNitroSse({ url });
const [secondsLeft, setSecondsLeft] = useState(0);

useEffect(() => {
  if (retryDelayMs === undefined) return;
  const retryAt = Date.now() + retryDelayMs;
  const update = () =>
    setSecondsLeft(Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)));
  update();
  const timer = setInterval(update, 1000);
  return () => clearInterval(timer);
}, [attempt, retryDelayMs]); // two retries in a row can have the same delay
```

The state stays `reconnecting` while the retry itself is in progress, so show something like "Reconnecting…" at `0`.

### Request context

`onBeforeRequest` receives a context that tells why it is called:

| Field            | Description                                                                                                                                                                                     |
| :--------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `attempt`        | `0` for a request made at once by `start()`, `restart()`, or a network change; the number of the retry otherwise.                                                                               |
| `lastStatusCode` | HTTP status of the last rejected request, until the stream opens. It stays set if `onBeforeRequest` itself fails, so a token refresh that failed is tried again. `undefined` if there was none. |

### `maxAuthRetries` semantics

| Rule                    | Behavior                                                                                                                                                                    |
| :---------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No `onBeforeRequest`    | `401`/`403` fail immediately; `maxAuthRetries` is ignored.                                                                                                                  |
| Counting                | Counts **consecutive** auth failures. Total attempts = `1 + maxAuthRetries` (`0` fails on the first `401`/`403`). The final failure emits once with `reason: 'auth_limit'`. |
| Counter reset           | Resets to `0` on `open`, `start()`, and `restart()`.                                                                                                                        |
| Interceptor failures    | Errors and timeouts in `onBeforeRequest` count too (`reason: 'interceptor_error'`, no `statusCode`).                                                                        |
| Backoff & reconnect cap | Auth retries follow normal backoff and count toward `maxReconnectAttempts` (`0` disables auth retries).                                                                     |
| `403` handling          | Retried like `401` when `onBeforeRequest` is set. To stop on a hard denial, inspect `event.data` in an `error` listener and call `stop()`.                                  |

### Detecting dead connections (`readTimeoutMs`)

`readTimeoutMs` detects dead connections. Any incoming data—including `:` comments—resets the timer. Set it to **2–3×** your server's heartbeat interval (e.g. `45000` for a 15s heartbeat). The 5-minute default (`300000`) can hide a half-open connection for up to 5 minutes.

### When JS falls behind

On iOS and Android, reading from the network pauses once about 16 MB of events are waiting for the JS thread, and resumes as your listeners catch up. No event is dropped, but the server is held back meanwhile and may close the connection if it limits how long a client can stall. On iOS, a pause longer than `readTimeoutMs` ends in a reconnect.

## Last-Event-ID

- A client starts with the first `Last-Event-ID` header in `options.headers` (case-insensitive; empty means none), then tracks IDs sent by the server. `start()`, `stop()`, `restart()`, and auto-reconnects preserve the current ID.
- `setLastProcessedId(id)` sets the ID for the next connection attempt (pass `''` to clear it). In the hook, it only works once `isReady` is `true`—pass `headers: { 'Last-Event-ID': savedId }` to resume on mount.
- **Hook (`useNitroSse`)**: The ID resets when the client is recreated (changing `autoStart`, any non-`headers` option, or adding/removing `onBeforeRequest` or `onBatch`). Updating `headers` keeps the client and ID intact, so it is safe for token rotation.
- `event.id` always holds the last seen ID, including IDs carried across reconnects or seeded from `headers['Last-Event-ID']` on iOS, Android, and Web.

## Differences from WHATWG EventSource

- Server events named `open`, `error`, `close`, `heartbeat`, or `state` go to `message` listeners (hook: `events[name]`), not lifecycle listeners.
- Leading and trailing whitespace in event names is trimmed when matching listeners (e.g. `event: price ` matches `price`; whitespace-only names count as unnamed). `event.event` keeps the raw name from the server.
- `408`, `429`, and `5xx` responses are retried automatically instead of failing.
- POST requests, custom headers, and `onBeforeRequest` are supported.

## Web entry (`react-native-nitro-sse/web`)

Web bundlers and Node pick the Web client on their own. Import it by name where they do not, such as to test your SSE code in React Native's Jest preset with a mocked `fetch` and without native modules:

```ts
import { createNitroSse } from 'react-native-nitro-sse/web';
```

The package ships ES modules, so Jest must transform it: allow `react-native-nitro-sse` in `transformIgnorePatterns`.

Do not use this entry in an iOS or Android app: it needs a `fetch()` that streams the response body, which React Native does not provide.

## Local test server

A minimal SSE server for local development and tests:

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

On the Android emulator, use `http://10.0.2.2:33333`. Cross-origin browser pages also need CORS headers, including `Access-Control-Allow-Headers: Cache-Control, Last-Event-ID`. [`example/script/sse-server.mjs`](example/script/sse-server.mjs) includes ready-made routes for `401`, `204`, `429` with `Retry-After`, named events, and gzip (note that browsers hide `Retry-After` cross-origin unless exposed via `Access-Control-Expose-Headers`).

## Migrating from 3.x to 4.0

### Client creation

Pass config directly to `createNitroSse(options)`. `setup()` and `NitroSseStateError` are removed, and the old batch callback is now `onBatch`. To change the URL or options, call `dispose()` and create a new client.

```ts
// 3.x
const sse = createNitroSse();
sse.setup({ url }, (events) => handleBatch(events));

// 4.0
const sse = createNitroSse({ url, onBatch: (events) => handleBatch(events) });
```

### `isConnected`

Removed from both the hook and client. Derive it from `state` (`getState()` on the client).

```ts
// 3.x
const { isConnected } = useNitroSse({ url });

// 4.0
const { state } = useNitroSse({ url });
const isActive =
  state === 'connecting' || state === 'open' || state === 'reconnecting';
```

### Headers

`setHeaders()` replaces `updateHeaders()` and overwrites the entire static header set instead of merging, so include every header you want to keep. In `useNitroSse`, removing a key from `headers` no longer recreates the client or reconnects. Headers set via `setHeaders()` persist across client recreations until the `headers` option changes.

```ts
// 3.x
sse.updateHeaders({ Authorization: 'Bearer NEW' });

// 4.0
sse.setHeaders({ 'X-App': 'demo', 'Authorization': 'Bearer NEW' });
```

### `autoParseJSON`

`parsedData` now uses `JSON.parse(data)` on every platform, supports any JSON root value, and defaults to `unknown`.

```ts
// 3.x
sse.addEventListener('price', (e) => show(e.parsedData?.amount));

// 4.0
sse.addEventListener<{ amount: number }>('price', (e) =>
  show(e.parsedData?.amount)
);
```

### Event types

`SseEvent` is now a discriminated union on `type`, and each event only contains fields for its kind (so `'statusCode' in e` and `Object.keys(e)` match across iOS, Android, and Web). `statusCode` is present only on `open` events and HTTP `error` events—no more `-1`, `200` on messages, or iOS transport codes. The `close` event is `{ type: 'close' }`.

If a listener is registered under a name that may be a lifecycle name, such as a variable of type `SseEventType`, its event is typed as `SseEvent`: narrow it by `type`.

In 3.x, `statusCode === -1` meant an error happened before any request was sent (`onBeforeRequest` failure, invalid URL, or failed hook creation). Use `reason` instead—do not switch to `statusCode === undefined`, which also matches network errors and timeouts.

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
    // auth_limit can also follow 401/403 responses, which include statusCode
    (e.reason === 'auth_limit' && e.statusCode === undefined);
  if (noRequest) handleNoRequest();
});
```

`reconnecting` state events (and `onStateChange`) are now sent for every scheduled retry, not only the first one of a series.

### Mock streaming

`mock` and `injectMockEvent()` are removed, and passing `mock` throws `NitroSseValidationError`. Point `url` at a [local test server](#local-test-server).

```ts
// 3.x
sse.setup({ url, mock: { mode: 'replace', data: [{ data: 'Hello' }] } });

// 4.0
const sse = createNitroSse({ url: 'http://localhost:33333/events' });
```

### Named events

`event: <name>` messages now go only to `<name>` listeners (hook: `events[name]`), not to `message` or `onMessage`.

```ts
// 3.x
sse.addEventListener('message', (e) => {
  if (e.event === 'price') updatePrice(e.data);
});

// 4.0
sse.addEventListener('price', (e) => updatePrice(e.data));
```

In development, unhandled event names log a warning once per name. **Apps using `onBatch` do not get this warning**, so audit your `message` / `onMessage` handlers manually.

### Lifecycle listeners

`open`, `error`, `close`, `heartbeat`, and `state` listeners (and their hook callbacks) no longer receive server events using those names. Use `message` listeners on the client or `events[name]` in the hook.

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

Heartbeats are forwarded to JS only while a `heartbeat` listener or `onHeartbeat` is registered. If you read heartbeats in `onBatch`, register a `heartbeat` listener. `readTimeoutMs` and `getStats()` still count them either way.

```ts
// 3.x
sse.setup({ url }, (events) => handleBatch(events));

// 4.0
const sse = createNitroSse({ url, onBatch: (events) => handleBatch(events) });
sse.addEventListener('heartbeat', () => {});
```

### `getStats()` after `dispose()`

On a disposed client, `getStats()` now throws `NitroSseDisposedError` instead of returning zeroed metrics. The hook's `getStats()` still returns `undefined`.

### `stale` state

Removed. Timeouts go straight to `reconnecting`—check [`reason`](#reason-values) instead.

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

Backoff and `maxReconnectAttempts` reset only after a session receives a message or stays open for `minStableConnectionMs`. Keep the default unless you need 3.x timing.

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

Unfollowed 3xx responses (e.g. `304`) now end in `failed` instead of reconnecting forever. Call `start()` to recover if needed.

```ts
// 3.x
sse.start(); // kept reconnecting automatically

// 4.0
sse.addEventListener('state', (e) => {
  if (e.state === 'failed' && e.reason === 'invalid_response') askToRetry();
});
```

### Auth limit (Web)

When `onBeforeRequest` failures exhaust `maxAuthRetries`, Web now emits a single `error` event (`reason: 'auth_limit'`), matching iOS and Android.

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

Unnamed events now have `event: undefined` (was `'message'`) and missing IDs have `id: undefined` (was `''`), matching Android and Web (see [Last-Event-ID](#last-event-id)).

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

> **Exports and peer dependency**: Internal helpers (`NitroSseClient`, `FetchSseDriver`, `validateConfig`, `sanitizeHeaders`, `warnInsecureCredentials`, `safeSerializeConfig`) are no longer exported—use `createNitroSse()` or `useNitroSse()`. `react-native-nitro-modules` must be `>= 0.37.2`.

---

## License

MIT
