# Migrating from 3.x to 4.0

Requires `react-native-nitro-modules` 0.37.2 and Android API 24.

## Client

```ts
// 3.x
const sse = createNitroSse();
sse.setup({ url }, onEvents);

// 4.0
const sse = createNitroSse({ url, onBatch: onEvents });
```

- To change the URL or options, call `dispose()` and create a new client.
- `isConnected`: Use `state` (`connecting`, `open`, or `reconnecting`).
- `updateHeaders()`: Use `setHeaders()`. It replaces all headers instead of merging.
- In the hook, removing a header or setting `headers` to `undefined` no longer reconnects. The open stream keeps its old headers, including `Authorization`, until the next connection. After a logout, call `stop()`, or `setHeaders({})` and then `restart()`.
- `getStats()`: Throws `NitroSseDisposedError` after `dispose()`.
- Removed `mock`, `injectMockEvent()`, `NitroSseStateError`, `NitroSseClient`, `FetchSseDriver`, `validateConfig`, `sanitizeHeaders`, `warnInsecureCredentials`, and `safeSerializeConfig`.

## Events

```ts
// 3.x
sse.addEventListener('message', (e) => {
  if (e.event === 'price') updatePrice(e.data);
});

// 4.0
sse.addEventListener('price', (e) => updatePrice(e.data));
```

- Named events no longer go to `message` listeners or `onMessage`. In development, a named event without a listener logs a warning, unless `onBatch` is set.
- Server events named `open`, `error`, `close`, `heartbeat`, or `state` go to `message` listeners. In the hook, they go to `events[name]`.
- `parsedData` can be any JSON value. Its type is `unknown` by default; set it with `addEventListener<T>()`.
- `statusCode` is only on `open` events and HTTP errors. Replace `-1` checks with `reason`: `interceptor_error`, `invalid_config`, or `auth_limit`.
- On iOS, `event` is `undefined` for unnamed events (was `'message'`), and `id` is `undefined` when missing (was `''`).
- `onBatch` only receives heartbeats when there is a `heartbeat` listener.

## Connection

- `stale` is removed. Check `reason` for `read_timeout` or `connect_timeout`.
- On iOS and Web, retries and `restart()` stay in `reconnecting` instead of going back to `connecting`.
- `reconnecting` is sent for every scheduled retry.
- Backoff and `maxReconnectAttempts` reset after a message or 10 seconds, not on every open. Set `minStableConnectionMs: 0` for the 3.x behavior.
- On iOS and Android, a 3xx response that is not followed ends in `failed`.
- On iOS, POST defaults to `application/json` (was `application/x-www-form-urlencoded`).
- On Android, `Content-Type` is sent exactly as you set it, without an added `; charset=utf-8`. A POST without a `body` has no default `Content-Type`.
- Header values with non-ASCII characters are sent as UTF-8. Android refused them, iOS cut them off, and Web sent some as Latin-1. Do not encode them yourself.
