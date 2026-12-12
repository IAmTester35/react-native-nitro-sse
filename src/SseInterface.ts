import type { AnyMap } from 'react-native-nitro-modules';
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
 * - `heartbeat`: Ping/Keep-alive signal.
 * - `state`: Connection state change.
 */
export type SseEventType =
  | 'open'
  | 'message'
  | 'error'
  | 'close'
  // TODO(breaking-change): Only push heartbeat events across JSI when a 'heartbeat' listener / onHeartbeat is
  // registered. Today every ':' comment line crosses JSI with its text in `message`, which is costly for servers
  // that send dense comment padding with batchingIntervalMs 0. Dead-connection detection does not depend on this
  // event (readTimeoutMs is reset by the transport). Breaking: the legacy onEvent callback would stop receiving it.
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
  | 'stale'
  | 'reconnecting'
  | 'paused'
  | 'closed'
  | 'failed';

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
  /** Body for POST requests. */
  body?: string;
  /**
   * Whether to continue processing events when the app is in the background.
   * Note: On iOS, this uses background tasks which are limited in time by the OS.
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
   * Maximum time (in ms) to wait for the initial server connection and handshake to complete.
   * Effectively the \"Connect Timeout\".
   * @default 15000
   */
  connectionTimeoutMs?: number;
  /**
   * Maximum idle time (in ms) allowed between receiving data packets or heartbeats.
   * If the server remains silent longer than this, the connection is considered stalled and will reconnect.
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
   * Whether to automatically parse message data as JSON in a background native thread.
   * If true and data is a root JSON Object ('{...}'), the parsed result is available in 'parsedData'.
   * Returns null for JSON arrays or primitives due to Nitro AnyMap object constraints.
   * @default false
   */
  autoParseJSON?: boolean;
  /**
   * Whether to automatically monitor network connectivity changes.
   * If true, the client will proactively reconnect when switching networks (WiFi <-> Cellular)
   * and pause/resume based on internet availability.
   * @default true
   */
  monitorNetwork?: boolean;
  /**
   * Configuration for mock streaming data.
   * Used for local testing and debugging.
   */
  mock?: SseMockConfig;
}

/**
 * Public client setup options, combining connection config with dynamic request interceptor.
 */
export interface SseClientOptions extends SseConfig {
  /**
   * Async interceptor called before every connection attempt (including auto-reconnects).
   * Use this to refresh tokens or calculate dynamic headers.
   * Note: This is protected by a native timeout to prevent the app from hanging.
   */
  onBeforeRequest?: () => Promise<Record<string, string>>;
}

export type SseMockMode = 'replace' | 'inject';

/**
 * Represents a single mock SSE event configuration.
 */
export interface SseMockEvent {
  /** The type of the event. */
  type?: SseEventType;
  /**
   * The raw payload of the event.
   * - For `message` events: holds the SSE `data` field.
   * - For HTTP `error` events (`statusCode >= 400`): holds the bounded raw HTTP error response body
   *   (up to 8192 UTF-8 bytes; `undefined` when empty). Attached to both retryable and terminal error
   *   events (`data` does not indicate a terminal failure—check connection `state` to distinguish
   *   `'reconnecting'` vs `'failed'`). Responses exceeding 8192 UTF-8 bytes are truncated, so wrap
   *   `JSON.parse(event.data)` in `try/catch`.
   */
  data?: string;
  /** The parsed JSON data, if autoParseJSON is enabled and parsing succeeds. */
  parsedData?: AnyMap;
  /** The event ID, if provided. */
  id?: string;
  /**
   * The event name, if provided (internal 'event' field in SSE).
   * Named events are delivered to both 'message' listeners and listeners registered for this name; check this field in 'message' handlers to avoid handling an event twice.
   */
  event?: string;
  /** System message or error description. */
  message?: string;
  /** HTTP status code if applicable. */
  statusCode?: number;
  /** Server-requested retry delay in milliseconds. */
  retry?: number;
  /** Custom delay in milliseconds before this event is dispatched. */
  delayMs?: number;
  /** The connection state if this event represents a state change. */
  state?: SseState;
}

/**
 * Configuration for mock streaming data.
 */
export interface SseMockConfig {
  /**
   * - 'replace': Simulates the stream completely in JavaScript without any native network connection.
   * - 'inject': Establishes the real server connection and injects mock events alongside it.
   */
  mode: SseMockMode;
  /**
   * The list of mock events to be streamed.
   */
  data: SseMockEvent[];
  /**
   * The frequency at which mock events are dispatched.
   * Represented in events per second.
   * @default 1
   */
  eventsPerSecond?: number;
  /**
   * Whether to loop the mock stream indefinitely.
   * @default false
   */
  loop?: boolean;
  /**
   * Probability of simulated connection drop/error events (0.0 to 1.0).
   * @default 0
   */
  errorRate?: number;
}

/**
 * Represents a single SSE event.
 */
export interface SseEvent<TData = AnyMap> {
  /** The type of the event. */
  type: SseEventType;
  /**
   * The raw payload of the event.
   * - For `message` events: holds the SSE `data` field.
   * - For HTTP `error` events (`statusCode >= 400`): holds the bounded raw HTTP error response body
   *   (up to 8192 UTF-8 bytes; `undefined` when empty). Attached to both retryable and terminal error
   *   events (`data` does not indicate a terminal failure—check connection `state` to distinguish
   *   `'reconnecting'` vs `'failed'`). Responses exceeding 8192 UTF-8 bytes are truncated, so wrap
   *   `JSON.parse(event.data)` in `try/catch`.
   */
  data?: string;
  /** The parsed JSON data, if autoParseJSON is enabled and parsing succeeds. */
  parsedData?: TData;
  /** The event ID, if provided. */
  id?: string;
  /**
   * The event name, if provided (internal 'event' field in SSE).
   * Named events are delivered to both 'message' listeners and listeners registered for this name; check this field in 'message' handlers to avoid handling an event twice.
   */
  event?: string;
  /** System message or error description. */
  message?: string;
  /** HTTP status code if applicable. */
  statusCode?: number;
  /** Server-requested retry delay in milliseconds. */
  retry?: number;
  /** The current connection state (only available if type is 'state'). */
  state?: SseState;
}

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
 * Listener for a specific SSE event.
 */
export type SseListener<TData = AnyMap> = (event: SseEvent<TData>) => void;

/**
 * Public interface for the NitroSse client, supporting typed event listeners.
 */
export interface SseClient {
  /** Whether the client instance has been disposed. */
  readonly isDisposed: boolean;

  /**
   * Configure SSE and setup event callback.
   * @param config The SSE configuration and client options.
   * @param onEvent Optional legacy batch callback for all events.
   */
  setup(config: SseClientOptions, onEvent?: (events: SseEvent[]) => void): void;

  /**
   * Register a listener for a specific event type ('message', 'open', etc.)
   * or a custom SSE event name (from the 'event:' field).
   * Server event names share the namespace with lifecycle types ('open', 'error', 'close', 'heartbeat', 'state'); use event.type to tell them apart.
   */
  addEventListener<TData = AnyMap>(
    type: string,
    listener: SseListener<TData>
  ): void;

  /**
   * Unregister a listener.
   */
  removeEventListener<TData = AnyMap>(
    type: string,
    listener: SseListener<TData>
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
   * Check if the client engine is currently running ('connecting', 'open', or 'reconnecting').
   * Use `getState() === 'open'` to check if the stream is actively open and ready.
   */
  isConnected(): boolean;
  /** Get stats. */
  getStats(): SseStats;
  /** Manually update headers. */
  updateHeaders(headers: Record<string, string>): void;
  /**
   * Set the event ID sent as `Last-Event-ID` on reconnects. Every `setup()` resets it to the
   * `Last-Event-ID` config header (or none); a value set before the first `setup()` wins.
   * @see README "Last-Event-ID"
   */
  setLastProcessedId(id: string): void;
  /** Manually inject a mock event into the stream (for testing/debugging). */
  injectMockEvent(event: Partial<SseEvent>): void;
  /** Get current connection state. */
  getState(): SseState;
  /** Explicitly dispose instance and release native threads/observers. */
  dispose(): void;
}
