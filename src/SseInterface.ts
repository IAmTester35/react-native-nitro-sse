/**
 * HTTP method to use for the SSE connection.
 */
export type HttpMethod = 'get' | 'post';

/**
 * Type of event received from the SSE stream.
 * - `open`: Connection established.
 * - `message`: Standard data message.
 * - `error`: Connection error or other failure.
 * - `close`: Connection closed (not typical for SSE, but used for cleanup).
 * - `heartbeat`: Ping/Keep-alive signal (an SSE `:` comment); delivered only while a `heartbeat`
 *   listener / `onHeartbeat` is registered.
 * - `state`: Connection state change.
 */
export type SseEventType =
  | 'open'
  | 'message'
  | 'error'
  | 'close'
  | 'heartbeat'
  | 'state';

/**
 * State of the SSE connection.
 * `failed` is terminal: no automatic recovery, even on network or foreground changes.
 * Call `start()` to begin a fresh cycle.
 * @see README "Connection Lifecycle & Recovery"
 */
export type SseState =
  | 'idle'
  | 'connecting'
  | 'open'
  | 'reconnecting'
  | 'paused'
  | 'closed'
  | 'failed';

/** Why the stream left `connecting`/`open`. Set on `error` events and on `state` events whose
 *  state is `reconnecting` or `failed`; `undefined` otherwise (including restart() and Retry Now).
 *  `reconnecting` repeats for every scheduled retry. */
export type SseEventReason =
  | 'connect_timeout'
  | 'read_timeout'
  | 'network_error'
  | 'http_error'
  | 'auth_error'
  | 'auth_limit'
  | 'interceptor_error'
  /** The client could not be created or the request could not be built (invalid options or URL,
   *  native module missing). */
  | 'invalid_config'
  | 'invalid_response'
  | 'parser_error'
  | 'max_reconnect_attempts'
  | 'server_closed';

/**
 * Configuration for the SSE connection.
 */
export interface SseConfig {
  /** The URL of the SSE endpoint. */
  url: string;
  /** HTTP method (default: 'GET'). */
  method?: HttpMethod;
  /** Custom HTTP headers to include in the request. */
  headers?: Record<string, string>;
  /** Body for POST requests; ignored for GET. Sent as `application/json` unless `headers` sets a `Content-Type`. */
  body?: string;
  /**
   * Keeps the stream open while the app is in the background, instead of pausing it.
   * Note: On iOS only for the limited time the OS grants, then it pauses; on Android the library does
   * not pause it. No effect on Web.
   * @default false
   */
  backgroundExecution?: boolean;
  /**
   * How long (in ms) to wait and group multiple events before sending them to the JS side.
   * High-frequency streams should use this to reduce JS bridge overhead and improve UI performance.
   * Set to 0 to deliver events immediately one-by-one.
   * @default 0
   */
  batchingIntervalMs?: number;
  /**
   * Maximum number of events to keep in the native buffer before forcing a flush to JS,
   * regardless of the `batchingIntervalMs`. Prevents memory pressure.
   * @default 1000
   */
  maxBufferSize?: number;
  /**
   * Maximum time (in ms) to wait for the server's response (iOS, Web).
   * Note: On Android it covers only the TCP connect; the TLS handshake and the wait for the response
   * are limited by `readTimeoutMs`.
   * On all platforms it also limits `onBeforeRequest`, separately. 0 means no limit.
   * @default 15000
   */
  connectionTimeoutMs?: number;
  /**
   * Maximum idle time (in ms) allowed between receiving data packets or heartbeats.
   * If the server remains silent longer than this, the connection is considered stalled and will reconnect
   * with `reason: 'read_timeout'`.
   * Any received data, including `:` comments, resets the timer. Recommended: 2-3x the server
   * heartbeat interval (e.g. 15s heartbeat => 45000); the default can hide a dead connection for 5 min.
   * @see README "Connection Lifecycle & Recovery"
   * @default 300000
   */
  readTimeoutMs?: number;
  /**
   * Initial delay (in ms) for reconnection attempts.
   * Subsequent attempts use exponential backoff.
   * Note: All platforms (iOS, Android, and Web) enforce a minimum effective reconnect floor of 1000ms
   * (including server-sent `retry:` directives) to prevent tight reconnect loops.
   * @default 1000
   */
  retryIntervalMs?: number;
  /**
   * Maximum delay (in ms) for reconnection attempts, applied before jitter. Also caps the server's
   * `retry:` field and HTTP `Retry-After`, so a server cannot postpone reconnects indefinitely.
   * @default 30000
   */
  maxRetryIntervalMs?: number;
  /**
   * Factor to randomize reconnection attempts (0.0 to 1.0).
   * 0 means no jitter, 1.0 means up to 100% randomization.
   * @default 0.5
   */
  jitterFactor?: number;
  /**
   * Maximum number of reconnection attempts before giving up.
   * Use -1 for infinite (default), 0 to disable auto-reconnection.
   * @default -1
   */
  maxReconnectAttempts?: number;
  /**
   * Maximum consecutive retries on HTTP 401/403 (or `onBeforeRequest` failures) before stopping.
   * Total attempts = 1 + maxAuthRetries; 0 stops at the first 401/403. Ignored without
   * `onBeforeRequest`. Resets on open, `start()` and `restart()`.
   * Retries also count toward `maxReconnectAttempts`.
   * @see README "maxAuthRetries semantics"
   * @default 3
   */
  maxAuthRetries?: number;
  /**
   * Whether to automatically monitor network connectivity changes.
   * If true, the client will proactively reconnect when switching networks (WiFi <-> Cellular)
   * and pause/resume based on internet availability.
   * @default true
   */
  monitorNetwork?: boolean;
  /**
   * Backoff and the `maxReconnectAttempts` counter reset only after a session receives a data event
   * or stays open this long. `0` resets on every open (v3 behavior).
   * @default 10000
   */
  minStableConnectionMs?: number;
}

/** Why `onBeforeRequest` is called. */
export interface SseBeforeRequestContext {
  /**
   * 0 for a request made at once by `start()`, `restart()` or a network change; for a scheduled retry, its
   * number, as in `SseStateEvent.attempt`.
   */
  attempt: number;
  /**
   * HTTP status of the last rejected request since the stream was last open, if any. It stays set while
   * `onBeforeRequest` itself fails, so a token refresh that failed is tried again.
   */
  lastStatusCode?: number;
}

/**
 * Options for `createNitroSse(options)`: the connection config plus JS-only callbacks.
 * Changing the URL or any option means `dispose()` and creating a new client.
 */
export interface SseClientOptions extends SseConfig {
  /**
   * Async interceptor called before every connection attempt (including auto-reconnects).
   * Use this to refresh tokens or calculate dynamic headers. `context.lastStatusCode === 401` means the
   * server refused the last credentials, so a token cached by the app must be replaced.
   * Note: This is protected by a native timeout to prevent the app from hanging.
   */
  onBeforeRequest?: (
    context: SseBeforeRequestContext
  ) => Promise<Record<string, string>>;
  /**
   * Web only: whether `fetch()` sends cookies. `'include'` also sends them to another origin, which must answer
   * with `Access-Control-Allow-Credentials: true` and the exact allowed origin. Ignored on iOS and Android.
   * @default 'same-origin'
   */
  credentials?: 'omit' | 'same-origin' | 'include';
  /**
   * Receives every batch delivered by the driver, before per-event listeners run: all event types
   * except `close`, which only listeners get (in a batch, look for a `state` event with `state: 'closed'`).
   * `heartbeat` events are included only while a `heartbeat` listener is registered.
   */
  onBatch?: (events: SseEvent[]) => void;
  /** Parse each message's `data` with JSON.parse into `parsedData`. Any JSON root is accepted (object,
   *  array, string, number, boolean, null). `parsedData` is `undefined` when `data` is not valid JSON.
   *  @default false */
  autoParseJSON?: boolean;
}

/** A server event, delivered to `message` or `<name>` listeners. */
export interface SseMessageEvent<TData = unknown> {
  type: 'message';
  /** The SSE `data` field. */
  data: string;
  /**
   * `JSON.parse(data)` when the client option `autoParseJSON` is on; `undefined` when it is off or
   * when `data` is not valid JSON.
   */
  parsedData?: TData;
  /** The last event ID seen on the stream; `undefined` when none. */
  id?: string;
  /**
   * The server's event name (`event: <name>`); `undefined` for unnamed events on every platform.
   * A named event is delivered to listeners registered for this name, not to 'message' listeners.
   * The names 'open', 'error', 'close', 'heartbeat' and 'state' are reserved for lifecycle events, so
   * server events using them go to 'message' listeners.
   */
  event?: string;
}

/** The stream was established. */
export interface SseOpenEvent {
  type: 'open';
  /** HTTP status code of the response. */
  statusCode: number;
}

/** The connection attempt or the stream failed; the `state` event that follows tells if it reconnects. */
export interface SseErrorEvent {
  type: 'error';
  /** Error description. */
  message: string;
  /** Why the stream failed. */
  reason: SseEventReason;
  /** Present only when an HTTP response was received. */
  statusCode?: number;
  /**
   * Bounded raw HTTP error body (up to 8192 UTF-8 bytes); `undefined` when empty. Attached to both
   * retryable and terminal errors: check the connection `state` to tell `'reconnecting'` from
   * `'failed'`. Longer bodies are truncated, so wrap `JSON.parse(event.data)` in `try/catch`.
   */
  data?: string;
  /** Server-requested retry delay in milliseconds. */
  retry?: number;
}

/** The connection was closed by `stop()`. */
export interface SseCloseEvent {
  type: 'close';
}

/** A keep-alive signal (an SSE `:` comment). */
export interface SseHeartbeatEvent {
  type: 'heartbeat';
  /** The comment text. */
  message: string;
}

/** The connection state changed. */
export interface SseStateEvent {
  type: 'state';
  /** The new connection state. */
  state: SseState;
  /** Set when `state` is `reconnecting` or `failed`; `undefined` otherwise. */
  reason?: SseEventReason;
  /**
   * How long the client waits before this retry (in ms), after jitter, `retry:` and `Retry-After`. Set, like
   * `attempt`, when a retry was scheduled; `undefined` for a reconnect that starts at once, as after `restart()`.
   */
  retryDelayMs?: number;
  /** The number of this retry, from 1. Counts as for `maxReconnectAttempts`: a stable session starts it again. */
  attempt?: number;
}

/**
 * Represents a single SSE event. Narrow by `type` to reach the fields of each kind.
 */
export type SseEvent<TData = unknown> =
  | SseMessageEvent<TData>
  | SseOpenEvent
  | SseErrorEvent
  | SseCloseEvent
  | SseHeartbeatEvent
  | SseStateEvent;

/** The event each lifecycle listener receives, by listener name. */
export interface SseLifecycleEventMap {
  open: SseOpenEvent;
  error: SseErrorEvent;
  close: SseCloseEvent;
  heartbeat: SseHeartbeatEvent;
  state: SseStateEvent;
}

/** The ASCII whitespace `String.prototype.trim()` removes; listener names are trimmed at run time. */
type Whitespace = ' ' | '\t' | '\n' | '\r' | '\v' | '\f';

type TrimWhitespace<S extends string> = S extends `${Whitespace}${infer R}`
  ? TrimWhitespace<R>
  : S extends `${infer R}${Whitespace}`
  ? TrimWhitespace<R>
  : S;

/**
 * The name of a server event as a listener registers it: any name except the lifecycle names (even
 * with surrounding whitespace), whose listeners receive lifecycle events instead. A name typed as
 * plain `string` cannot be checked and is accepted; so is any name in a call that passes the data
 * type explicitly (`addEventListener<T>(...)`), because TypeScript then no longer infers the name.
 */
export type SseServerEventName<K extends string = string> =
  // `K extends unknown` checks each member of a union, so 'open' | 'message' is not accepted as a whole
  K extends unknown
    ? TrimWhitespace<K> extends keyof SseLifecycleEventMap
      ? never
      : K
    : never;

export type SseDisconnectReason =
  | 'user_stop'
  | 'network_error'
  | 'server_error'
  | 'parser_error'
  | 'timeout';

/**
 * Statistics about the SSE connection.
 */
export interface SseStats {
  // === Transport & Socket ===
  /** Raw bytes received from the network socket before decompression. */
  rawBytesReceived: number;
  /** Decompressed bytes received (if gzip/compression applied). */
  decompressedBytesReceived?: number;
  /** Decoded payload byte length (for backward compatibility). */
  totalBytesReceived: number;
  /** Number of data chunks/packets read from the network transport. */
  chunksReceived: number;
  /** HTTP response status code of the current or last connection attempt. */
  lastStatusCode?: number;

  // === Parser & Framing ===
  /** Total valid SSE message events parsed and emitted. */
  totalEventsReceived: number;
  /** Total SSE comment lines (':') received as heartbeats. */
  commentsReceived: number;
  /** Total raw lines processed by the SSE parser. */
  linesParsed: number;
  /** Number of parsing errors encountered (line length limit exceeded, invalid UTF-8, etc.). */
  parseErrors: number;
  /** Latest retry delay requested by server via 'retry:' directive (ms). Effective reconnect delays still enforce a 1000ms minimum floor. */
  serverRetryDelayMs?: number;

  // === Latency & Timing ===
  /** Epoch timestamp (ms) when the active connection was established. */
  connectedAt?: number;
  /** Latency in ms from connection start to first body byte received. */
  timeToFirstByteMs?: number;
  /** Epoch timestamp (ms) of the most recently received event. */
  lastEventTime?: number;
  /** Epoch timestamp (ms) of the most recently received heartbeat/comment. */
  lastHeartbeatTime?: number;
  /** Maximum elapsed time (ms) between consecutive events/heartbeats (stall detection). */
  maxEventGapMs: number;

  // === Buffer & Backpressure ===
  /** Number of events currently waiting in the dispatch buffer. */
  eventsBuffered: number;
  /** Maximum number of events queued in the buffer at any one time (high-water mark). */
  peakBufferedEvents: number;
  /** Total number of buffer flushes to JavaScript. */
  bufferFlushCount: number;
  /** Total number of early flushes triggered because buffer reached maxBufferSize. */
  bufferOverflowCount: number;

  // === Reconnection & Diagnostics ===
  /** Total connection attempts made (initial and retries). */
  connectionAttempts: number;
  /** Number of successful reconnections. */
  reconnectCount: number;
  /** Delay in ms used for the last reconnect attempt. */
  lastReconnectDelayMs?: number;
  /** Reason for the last disconnection. */
  disconnectReason?: SseDisconnectReason;
  /** Timestamp of the last error event. */
  lastErrorTime?: number;
  /** Error code or domain of the last error. */
  lastErrorCode?: string;
}

/**
 * Listener for server events: unnamed ones ('message') or a custom event name.
 */
export type SseListener<TData = unknown> = (
  event: SseMessageEvent<TData>
) => void;

/**
 * Public interface for the NitroSse client, supporting typed event listeners.
 */
export interface SseClient {
  /** Whether the client instance has been disposed. */
  readonly isDisposed: boolean;

  /**
   * Register a lifecycle listener. The names 'open', 'error', 'close', 'heartbeat' and 'state' only
   * receive events of that `type`; a server event with one of these names is delivered to 'message'
   * listeners.
   * A function added twice is still called once per event.
   * @returns A function that undoes this call. A function added twice stays until both are undone, or until
   * `removeEventListener()` removes it at once. It does nothing once the client is disposed.
   */
  addEventListener<K extends keyof SseLifecycleEventMap>(
    type: K,
    listener: (event: SseLifecycleEventMap[K]) => void
  ): () => void;
  /**
   * Register a listener for server events: 'message', or a custom SSE event name (from the 'event:'
   * field).
   * @returns A function that undoes this call, as for lifecycle listeners.
   */
  addEventListener<TData = unknown, K extends string = string>(
    type: SseServerEventName<K>,
    listener: SseListener<TData>
  ): () => void;
  /**
   * Register one listener for a name that may be a lifecycle name or a server event name, such as a
   * variable of type `SseEventType`. Narrow the event by `type`.
   * @returns A function that undoes this call, as for lifecycle listeners.
   */
  addEventListener<TData = unknown>(
    type: string,
    listener: (event: SseEvent<TData>) => void
  ): () => void;

  /**
   * Unregister a listener.
   */
  removeEventListener<K extends keyof SseLifecycleEventMap>(
    type: K,
    listener: (event: SseLifecycleEventMap[K]) => void
  ): void;
  removeEventListener<TData = unknown, K extends string = string>(
    type: SseServerEventName<K>,
    listener: SseListener<TData>
  ): void;
  removeEventListener<TData = unknown>(
    type: string,
    listener: (event: SseEvent<TData>) => void
  ): void;

  /**
   * Unregister all listeners, optionally filtered by event type.
   */
  removeAllEventListeners(type?: string): void;

  /** Start the connection. */
  start(): void;
  /** Stop the connection. */
  stop(): void;
  /**
   * Restart the connection (stop + start). Resets the auth retry counter and backoff, so it can
   * also be used to recover from `failed`.
   * @see README "Connection Lifecycle & Recovery"
   */
  restart(): void;
  /** Force flush buffered events to JS. */
  flush(): void;
  /**
   * Returns connection metrics.
   * @throws {NitroSseDisposedError} after `dispose()`.
   */
  getStats(): SseStats;
  /**
   * Replaces the static request headers; applies from the next connection attempt. Headers returned
   * by onBeforeRequest are still merged on top. A `Last-Event-ID` key has no effect: use
   * setLastProcessedId().
   */
  setHeaders(headers: Record<string, string>): void;
  /**
   * Set the event ID sent as `Last-Event-ID`, effective from the next connection attempt.
   * The client starts from the `Last-Event-ID` entry of `options.headers` (or none).
   * @see README "Last-Event-ID"
   */
  setLastProcessedId(id: string): void;
  /** Get current connection state. */
  getState(): SseState;
  /** Explicitly dispose instance and release native threads/observers. */
  dispose(): void;
}
