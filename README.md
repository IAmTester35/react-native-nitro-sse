# react-native-nitro-sse

Server-Sent Events (SSE) client for React Native, built on Nitro Modules (JSI), with Web support.

---

## Features

- **Native (iOS/Android)**: Streams through URLSession and OkHttp, connected to JS with Nitro Modules.
- **Web**: Pure JS client built on Fetch Streams.
- **Reconnection**: Exponential backoff with jitter. Supports `retry:` and `Retry-After`.
- **Token refresh**: Get new headers before every connection with `onBeforeRequest`.
- **Lifecycle & Network**: Pauses and resumes when the app state or network changes.
- **Event Batching**: Configurable batch interval and buffer size.
- **Diagnostics**: DevTools network inspection and connection metrics (`getStats()`).

---

## Platform Support

| Platform    | Implementation             | Requires           |
| :---------- | :------------------------- | :----------------- |
| **iOS**     | Nitro Modules + URLSession | —                  |
| **Android** | Nitro Modules + OkHttp     | API 24 (Android 7) |
| **Web**     | Fetch Streams              | —                  |

---

## Installation

```sh
npm install react-native-nitro-sse react-native-nitro-modules
# or
yarn add react-native-nitro-sse react-native-nitro-modules
```

> **Note**: Web-only projects do not need `react-native-nitro-modules`.

Upgrading from 3.x? See the [migration guide](MIGRATION.md).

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

| API                  | Use it for                                 | Lifecycle                                 |
| :------------------- | :----------------------------------------- | :---------------------------------------- |
| **`useNitroSse`**    | React components                           | Automatic (mount/unmount)                 |
| **`createNitroSse`** | Stores (Zustand/Redux), services, headless | You call `start()`, `stop()`, `dispose()` |

### Hook

```tsx
import { Text } from 'react-native';
import { useNitroSse } from 'react-native-nitro-sse';

interface StreamEvents {
  price_update: { symbol: string; price: number };
}

export function EventStream() {
  const { state } = useNitroSse<StreamEvents>({
    url: 'https://api.example.com/events',
    headers: { Authorization: 'Bearer TOKEN' },
    autoParseJSON: true,
    // Unnamed events
    onMessage: (e) => console.log(e.parsedData ?? e.data),
    // Named events ('event: <name>')
    events: {
      price_update: (e) => console.log(e.parsedData?.price),
    },
    onError: (e) => console.error(e.reason, e.message),
  });

  return <Text>Status: {state}</Text>;
}
```

### Client

```ts
import { createNitroSse } from 'react-native-nitro-sse';

const sse = createNitroSse({
  url: 'https://api.example.com/events',
  headers: { Authorization: 'Bearer TOKEN' },
  autoParseJSON: true,
});

// Unnamed events
sse.addEventListener('message', (e) => console.log(e.parsedData ?? e.data));
// Named events ('event: <name>')
sse.addEventListener('price_update', (e) => console.log(e.data));
sse.addEventListener('error', (e) => console.error(e.reason, e.message));

sse.start();

// sse.dispose();
```

To change the URL or options, call `dispose()` and create a new client. To change headers, call `setHeaders()`.

### Refreshing tokens

`onBeforeRequest` runs before every connection, including reconnects. The headers it returns are merged over `headers`.

```ts
const sse = createNitroSse({
  url: 'https://api.example.com/events',
  onBeforeRequest: async ({ lastStatusCode }) => {
    const token = await getToken({ forceRefresh: lastStatusCode === 401 });
    return { Authorization: `Bearer ${token}` };
  },
});
```

| Context          | Description                                                                     |
| :--------------- | :------------------------------------------------------------------------------ |
| `attempt`        | Retry number. `0` after `start()`, `restart()`, or a network change.            |
| `lastStatusCode` | HTTP status of the last failed request. `undefined` once the stream has opened. |

---

## API Reference

<a id="configuration-reference-sseclientoptions"></a>
<a id="configuration-reference-sseconfig"></a>

<details>
<summary><b>Options (<code>SseClientOptions</code>)</b></summary>

Used by both `createNitroSse()` and `useNitroSse()`.

**Request**

| Option            | Type                                           | Default         | Description                                                                          |
| :---------------- | :--------------------------------------------- | :-------------- | :----------------------------------------------------------------------------------- |
| `url`             | `string`                                       | —               | **Required**. SSE endpoint URL.                                                      |
| `method`          | `'get' \| 'post'`                              | `'get'`         | HTTP method.                                                                         |
| `headers`         | `Record<string, string>`                       | `{}`            | Request headers.                                                                     |
| `body`            | `string`                                       | —               | POST body. Sent as `application/json` unless you set `Content-Type`.                 |
| `onBeforeRequest` | `(context) => Promise<Record<string, string>>` | —               | Returns headers before each connection. See [Refreshing tokens](#refreshing-tokens). |
| `credentials`     | `'omit' \| 'same-origin' \| 'include'`         | `'same-origin'` | Web only. Use `'include'` to send cookies to another origin.                         |

**Events**

| Option               | Type                           | Default | Description                                                           |
| :------------------- | :----------------------------- | :------ | :-------------------------------------------------------------------- |
| `autoParseJSON`      | `boolean`                      | `false` | Parses `data` into `parsedData`. `undefined` if it is not valid JSON. |
| `onBatch`            | `(events: SseEvent[]) => void` | —       | Receives each batch before the listeners. Does not include `close`.   |
| `batchingIntervalMs` | `number`                       | `0`     | Batching delay. `0` sends events immediately.                         |
| `maxBufferSize`      | `number`                       | `1000`  | Number of buffered events that forces a flush.                        |

**Connection**

| Option                | Type      | Default  | Description                                                                               |
| :-------------------- | :-------- | :------- | :---------------------------------------------------------------------------------------- |
| `connectionTimeoutMs` | `number`  | `15000`  | Time to wait for a response, and for `onBeforeRequest`. `0` means no limit.               |
| `readTimeoutMs`       | `number`  | `300000` | Reconnects when no data arrives for this long. See [Dead connections](#dead-connections). |
| `monitorNetwork`      | `boolean` | `true`   | Pauses and resumes on network changes.                                                    |
| `backgroundExecution` | `boolean` | `false`  | Keeps the stream open in the background. On iOS, only for the time the system allows.     |

On Android, `connectionTimeoutMs` only covers the TCP connection. The TLS handshake and response use `readTimeoutMs`.

**Reconnection**

| Option                  | Type     | Default | Description                                                                             |
| :---------------------- | :------- | :------ | :-------------------------------------------------------------------------------------- |
| `retryIntervalMs`       | `number` | `1000`  | First reconnect delay. The minimum is `1000`.                                           |
| `maxRetryIntervalMs`    | `number` | `30000` | Longest reconnect delay, before jitter. Also limits `retry:` and `Retry-After`.         |
| `jitterFactor`          | `number` | `0.5`   | Random part of the delay (`0.0` to `1.0`).                                              |
| `maxReconnectAttempts`  | `number` | `-1`    | `-1` means no limit, `0` disables reconnects.                                           |
| `maxAuthRetries`        | `number` | `3`     | Retries after `401`/`403`. See [`maxAuthRetries` semantics](#maxauthretries-semantics). |
| `minStableConnectionMs` | `number` | `10000` | The backoff resets after a message or after this time. `0` resets on every open.        |

</details>

<details>
<summary><b>Hook (<code>useNitroSse</code>)</b></summary>

**Options**

All client options above, plus:

| Option          | Type                          | Description                                               |
| :-------------- | :---------------------------- | :-------------------------------------------------------- |
| `autoStart`     | `boolean`                     | Starts on mount and when the URL changes. Default `true`. |
| `onMessage`     | `(event) => void`             | Unnamed events and `event: message`.                      |
| `events`        | `{ [name]: (event) => void }` | Named events.                                             |
| `onOpen`        | `(event) => void`             | The stream opened.                                        |
| `onError`       | `(event) => void`             | The connection failed.                                    |
| `onClose`       | `(event) => void`             | The stream was closed by `stop()`.                        |
| `onHeartbeat`   | `(event) => void`             | SSE comments (`:`).                                       |
| `onStateChange` | `(state, reason?) => void`    | The state changed or a retry was scheduled.               |

**Return value**

| Property       | Type                          | Description                                                                          |
| :------------- | :---------------------------- | :----------------------------------------------------------------------------------- |
| `state`        | `SseState`                    | Current [state](#connection-lifecycle--recovery).                                    |
| `reason`       | `SseEventReason \| undefined` | Why the stream is `reconnecting` or `failed`. See [`reason` values](#reason-values). |
| `retryDelayMs` | `number \| undefined`         | Delay before the next retry. See [Reconnect delay](#reconnect-delay).                |
| `attempt`      | `number \| undefined`         | Number of the next retry, from `1`.                                                  |
| `isReady`      | `boolean`                     | `true` once the client is created.                                                   |
| `client`       | `SseClient \| null`           | The client, or `null` before it is created.                                          |

Also returns `start()`, `stop()`, `restart()`, `flush()`, `setHeaders()`, `setLastProcessedId()`, and `getStats()` from the client:

- `setHeaders()` applies until the `headers` option changes.
- Changing or removing `headers` does not reconnect. To drop credentials from an open stream, for example after a logout, call `stop()`, or `setHeaders({})` and then `restart()`.
- `setLastProcessedId()` only works when `isReady` is `true`.

</details>

<details>
<summary><b>Client (<code>SseClient</code>)</b></summary>

| Method                                | Description                                                                        |
| :------------------------------------ | :--------------------------------------------------------------------------------- |
| `start()`                             | Starts the stream. While `reconnecting`, retries immediately.                      |
| `stop()`                              | Closes the stream. You can start it again.                                         |
| `restart()`                           | Closes the stream and reconnects.                                                  |
| `dispose()`                           | Closes the stream and releases native resources. The client cannot be used again.  |
| `isDisposed`                          | `true` after `dispose()`.                                                          |
| `addEventListener(type, listener)`    | Adds a listener. Returns a function that removes it.                               |
| `removeEventListener(type, listener)` | Removes a listener.                                                                |
| `removeAllEventListeners(type?)`      | Removes all listeners, or all listeners of one type.                               |
| `setHeaders(headers)`                 | Replaces all static headers from the next connection.                              |
| `setLastProcessedId(id)`              | Sets `Last-Event-ID` for the next connection. See [Last-Event-ID](#last-event-id). |
| `flush()`                             | Sends buffered events now.                                                         |
| `getState()`                          | Returns the current [state](#connection-lifecycle--recovery).                      |
| `getStats()`                          | Returns connection metrics.                                                        |

**`getStats()` fields**

| Group      | Fields                                                                                                               |
| :--------- | :------------------------------------------------------------------------------------------------------------------- |
| Transport  | `rawBytesReceived`, `decompressedBytesReceived`, `totalBytesReceived`, `chunksReceived`, `lastStatusCode`            |
| Parser     | `totalEventsReceived`, `commentsReceived`, `linesParsed`, `parseErrors`, `serverRetryDelayMs`                        |
| Timing     | `connectedAt`, `timeToFirstByteMs`, `lastEventTime`, `lastHeartbeatTime`, `maxEventGapMs`                            |
| Buffer     | `eventsBuffered`, `peakBufferedEvents`, `bufferFlushCount`, `bufferOverflowCount`                                    |
| Connection | `connectionAttempts`, `reconnectCount`, `lastReconnectDelayMs`, `disconnectReason`, `lastErrorTime`, `lastErrorCode` |

</details>

<details>
<summary><b>Events (<code>SseEvent</code>)</b></summary>

| `type`      | Sent when                                 | Fields                                                |
| :---------- | :---------------------------------------- | :---------------------------------------------------- |
| `message`   | The server sends an event                 | `data`, `parsedData?`, `id?`, `event?`                |
| `open`      | The stream opens                          | `statusCode`                                          |
| `error`     | The connection fails                      | `message`, `reason`, `statusCode?`, `data?`, `retry?` |
| `close`     | `stop()` closes the stream                | —                                                     |
| `state`     | The state changes or a retry is scheduled | `state`, `reason?`, `retryDelayMs?`, `attempt?`       |
| `heartbeat` | The server sends a comment (`:`)          | `message`                                             |

- Named events (`event: <name>`) only go to listeners of that name. In development, a named event without a listener logs a warning, unless `onBatch` is set.
- `heartbeat` events are only sent when you listen for them.

</details>

<details>
<summary><b>Errors (<code>NitroSseError</code>)</b></summary>

All errors thrown by the library extend `NitroSseError`, which has `code`, `message`, and `details`.

| Error                         | Code                                   | Thrown when                                 |
| :---------------------------- | :------------------------------------- | :------------------------------------------ |
| `NitroSseValidationError`     | `INVALID_CONFIG` \| `INVALID_ARGUMENT` | An option or argument is invalid.           |
| `NitroSseDisposedError`       | `CLIENT_DISPOSED`                      | A method is called after `dispose()`.       |
| `NitroSseModuleNotFoundError` | `NATIVE_MODULE_NOT_FOUND`              | The native module is missing (iOS/Android). |

</details>

---

## Connection Lifecycle & Recovery

States: `idle`, `connecting`, `open`, `reconnecting`, `paused`, `closed`, `failed`.

- `reconnecting`: Stays until the stream opens or fails, including during a retry.
- `paused`: No network, or the app is in the background. Resumes automatically.
- `failed`: Does not reconnect automatically. Call `start()` or `restart()`.

### `reason` values

`error` events, and `state` events for `reconnecting` and `failed`, have a `reason`:

| `reason`                 | Meaning                                                              | Next state                                                 |
| :----------------------- | :------------------------------------------------------------------- | :--------------------------------------------------------- |
| `network_error`          | The connection failed or was lost.                                   | `reconnecting`                                             |
| `connect_timeout`        | The stream did not open in time.                                     | `reconnecting`                                             |
| `read_timeout`           | No data for `readTimeoutMs`.                                         | `reconnecting`                                             |
| `server_closed`          | The server closed the stream. Has no `error` event.                  | `reconnecting`                                             |
| `interceptor_error`      | `onBeforeRequest` failed or timed out.                               | `reconnecting`                                             |
| `http_error`             | HTTP error other than `401`/`403`.                                   | `reconnecting` for `408`, `429`, `5xx`; otherwise `failed` |
| `auth_error`             | HTTP `401`/`403`.                                                    | `reconnecting` with `onBeforeRequest`; otherwise `failed`  |
| `auth_limit`             | `maxAuthRetries` reached.                                            | `failed`                                                   |
| `max_reconnect_attempts` | `maxReconnectAttempts` reached.                                      | `failed`                                                   |
| `invalid_response`       | Not an SSE response: `204`, other 2xx, 3xx, or wrong `Content-Type`. | `failed`                                                   |
| `invalid_config`         | Invalid URL or options, or the native module is missing.             | `failed`                                                   |
| `parser_error`           | A line or event is larger than 16 MB.                                | `failed`                                                   |

### Reconnect delay

- The delay doubles after each failure, from `retryIntervalMs` up to `maxRetryIntervalMs`.
- A server `retry:` value replaces `retryIntervalMs`. `Retry-After` is used for `429` and `503`.
- The delay and `maxReconnectAttempts` reset after a message, or after the stream stays open for `minStableConnectionMs`.
- `retryDelayMs` and `attempt` describe the scheduled retry. They are `undefined` after `restart()`.

### `maxAuthRetries` semantics

- Without `onBeforeRequest`, `401` and `403` fail immediately.
- With it, they are retried up to `maxAuthRetries` times in a row. Errors in `onBeforeRequest` count too.
- The counter resets when the stream opens, and on `start()` or `restart()`.
- These retries also count toward `maxReconnectAttempts`.

### HTTP error body

`event.data` has the response body, cut at 8192 bytes. It is also set on errors that will be retried.

### Dead connections

Any data resets `readTimeoutMs`, including comments (`:`). Set it to 2–3 times your server's heartbeat interval.

### Slow listeners

On iOS and Android, reading pauses when about 16 MB of events are waiting for JS. No event is dropped. On iOS, a pause longer than `readTimeoutMs` causes a reconnect.

---

## Last-Event-ID

The last event ID is sent on every reconnect. `stop()`, `start()`, and `restart()` keep it.

- To resume from a saved ID, pass a `Last-Event-ID` header.
- `event.id` is the last ID received, even if the event has no `id:` field.
- `setLastProcessedId(id)` changes the ID for the next connection. Pass `''` to clear it.
- In the hook, the ID is lost when an option other than `headers` changes, because the client is recreated.

---

## Differences from EventSource

- Supports POST, custom headers, and `onBeforeRequest`.
- Retries `408`, `429`, and `5xx` responses.
- Server events named `open`, `error`, `close`, `heartbeat`, or `state` go to `message` listeners. In the hook, they go to `events[name]`.
- Ignores spaces around event names when matching listeners.

---

## Jest

Use the Web client to test with a mocked `fetch` and no native modules. Not for iOS or Android apps.

```ts
import { createNitroSse } from 'react-native-nitro-sse/web';
```

The package ships ES modules, so exclude it from `transformIgnorePatterns`.

---

## License

MIT
