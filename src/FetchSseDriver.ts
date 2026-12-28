import { findLastEventIdHeader, type SseDriver } from './SseDriver';
import type {
  SseConfig,
  SseDisconnectReason,
  SseEvent,
  SseEventReason,
  SseState,
  SseStats,
} from './SseInterface';
import { SseEventParser, type SseEventParserDelegate } from './SseEventParser';

declare const window: any;

function getUtf8ByteCount(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < str.length &&
      str.charCodeAt(i + 1) >= 0xdc00 &&
      str.charCodeAt(i + 1) <= 0xdfff
    ) {
      bytes += 4;
      i++;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function isValidNonNegative(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

const DEFAULT_MAX_BUFFER_SIZE = 1000;
/** Hard upper bound on buffered events, matching SseEventBuffer on Android (Kotlin) and iOS (Swift). */
const HARD_MAX_BUFFER_SIZE = 10_000;
/** Maximum UTF-8 bytes to read from HTTP error responses, matching native 8KB cap. */
const MAX_ERROR_BODY_BYTES = 8192;
/** Maximum characters of error body preview included in `event.message` (`event.data` retains the full 8KB body). */
const MAX_ERROR_MESSAGE_BODY_CHARS = 256;
/** Attempts in a row without a settled request before each further one first yields to the event loop. */
const MAX_UNPACED_ATTEMPTS = 20;

function formatErrorBodyPreview(errorBody?: string): string | undefined {
  const trimmed = errorBody?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_ERROR_MESSAGE_BODY_CHARS
    ? `${trimmed.slice(0, MAX_ERROR_MESSAGE_BODY_CHARS)}…`
    : trimmed;
}

/** `base` with `overrides` on top. Header names are case-insensitive, so a match in any casing is replaced. */
function overlayHeaders(
  base: Record<string, string>,
  overrides: Record<string, string>
): Record<string, string> {
  const replaced = new Set(
    Object.keys(overrides ?? {}).map((name) => name.toLowerCase())
  );
  const kept = Object.entries(base).filter(
    ([name]) => !replaced.has(name.toLowerCase())
  );
  return { ...Object.fromEntries(kept), ...overrides };
}

/** Why the platform refuses to build a request with these headers, or `undefined` if it accepts them. */
function describeInvalidHeaders(
  headers: Record<string, string>
): string | undefined {
  if (typeof Headers !== 'function') return undefined;
  try {
    // Constructed only for its validation of names and values.
    // eslint-disable-next-line no-new
    new Headers(headers);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Clock for session stability. Monotonic where the platform has one, so a system clock change cannot make
 * a session look longer or shorter than it was (iOS and Android use monotonic clocks too).
 */
function monotonicNowMs(): number {
  return typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function resolveMaxBufferSize(val: unknown): number {
  return typeof val === 'number' && Number.isFinite(val) && val > 0
    ? Math.min(Math.floor(val), HARD_MAX_BUFFER_SIZE)
    : DEFAULT_MAX_BUFFER_SIZE;
}

/**
 * Calculates exponential backoff with full symmetric jitter matching iOS/Android.
 */
class SseReconnectStrategy {
  private _backoffCounter = 0;
  private _currentReconnectAttempts = 0;
  private _retryInterval = 1.0; // in seconds
  private _maxRetryInterval = 30.0;
  private _jitterFactor = 0.5;
  private _maxReconnectAttempts = -1;
  private _minStableConnectionMs = 10000;

  /** The session currently open; consumed by settleSession(). */
  private _session?: { openedAtMs: number; receivedData: boolean };

  configure(
    retryIntervalMs?: number,
    maxRetryIntervalMs?: number,
    jitterFactor?: number,
    maxReconnectAttempts?: number,
    minStableConnectionMs?: number
  ): void {
    if (isValidNonNegative(retryIntervalMs)) {
      this._retryInterval = retryIntervalMs / 1000.0;
    } else {
      this._retryInterval = 1.0;
    }

    if (isValidNonNegative(maxRetryIntervalMs)) {
      this._maxRetryInterval = maxRetryIntervalMs / 1000.0;
    } else {
      this._maxRetryInterval = 30.0;
    }

    if (typeof jitterFactor === 'number' && Number.isFinite(jitterFactor)) {
      this._jitterFactor = Math.min(Math.max(0.0, jitterFactor), 1.0);
    } else {
      this._jitterFactor = 0.5;
    }

    if (isValidNonNegative(maxReconnectAttempts)) {
      this._maxReconnectAttempts = maxReconnectAttempts;
    } else {
      this._maxReconnectAttempts = -1;
    }

    if (isValidNonNegative(minStableConnectionMs)) {
      this._minStableConnectionMs = minStableConnectionMs;
    } else {
      this._minStableConnectionMs = 10000;
    }
  }

  get maxReconnectAttempts(): number {
    return this._maxReconnectAttempts;
  }

  hasReachedMaxAttempts(): boolean {
    if (this._maxReconnectAttempts === -1) return false;
    return this._currentReconnectAttempts >= this._maxReconnectAttempts;
  }

  recordAttempt(): void {
    this._currentReconnectAttempts++;
  }

  nextDelayMs(isError: boolean): number {
    this._currentReconnectAttempts++;
    let base: number;
    if (isError) {
      if (this._retryInterval <= 0) {
        // 0 * 2^n becomes NaN once 2^n overflows to Infinity.
        base = 0;
      } else {
        const rawBase =
          this._retryInterval * Math.pow(2.0, this._backoffCounter);
        base = Number.isFinite(rawBase)
          ? Math.min(rawBase, this._maxRetryInterval)
          : this._maxRetryInterval;
      }
      this._backoffCounter++;
    } else {
      base = Math.min(this._retryInterval, this._maxRetryInterval);
    }

    const randomFactor =
      1.0 - this._jitterFactor + Math.random() * (2 * this._jitterFactor);
    const delay = base * randomFactor;

    // Minimum floor of 1000ms enforced across all platforms, capped at max 32-bit signed int for timer safety
    const MAX_TIMER_MS = 2_147_483_647;
    const ms = Number.isFinite(delay) ? delay * 1000.0 : MAX_TIMER_MS;
    return Math.min(Math.max(ms, 1000.0), MAX_TIMER_MS);
  }

  get hasOpenSession(): boolean {
    return this._session !== undefined;
  }

  markSessionOpened(nowMs: number): void {
    this._session = { openedAtMs: nowMs, receivedData: false };
  }

  /** Records a data event; comments, `retry:` and lone `id:` fields do not count. No-op without an open session. */
  markDataReceived(): void {
    if (this._session) {
      this._session.receivedData = true;
    }
  }

  /**
   * Ends the current session. Resets the backoff and attempt counters if it proved stable: it received
   * data or stayed open for `minStableConnectionMs`. Returns whether it was stable.
   */
  settleSession(nowMs: number): boolean {
    const session = this._session;
    this._session = undefined;
    const stable =
      session !== undefined &&
      (session.receivedData ||
        nowMs - session.openedAtMs >= this._minStableConnectionMs);
    if (stable) {
      this.reset();
    }
    return stable;
  }

  /** Clears the backoff exponent, the attempt counter and any open session. */
  reset(): void {
    this._backoffCounter = 0;
    this._currentReconnectAttempts = 0;
    this._session = undefined;
  }

  updateRetryInterval(retryMs: number): void {
    if (isValidNonNegative(retryMs)) {
      this._retryInterval = retryMs / 1000.0;
    }
  }
}

/**
 * Web SSE Driver executing server-sent events using WHATWG fetch(), ReadableStream, and TextDecoder.
 */
export class FetchSseDriver implements SseDriver, SseEventParserDelegate {
  private _config?: SseConfig;
  private _onBeforeRequest?: () => Promise<Record<string, string>>;
  private _dispatchEvents: (events: SseEvent[]) => void;

  private _state: SseState = 'idle';
  private _lastEmittedStateReason?: SseEventReason;
  private _isRunning = false;
  private _isReconnecting = false;
  private _lastProcessedId?: string;
  /** Static request headers, replaced wholesale by setHeaders(); read when each request is built. */
  private _staticHeaders: Record<string, string> = {};
  private _heartbeatEventsEnabled = false;
  private _consecutiveAuthErrors = 0;
  private _connectionAttemptVersion = 0;
  /** Attempts since a request last settled; see `MAX_UNPACED_ATTEMPTS`. */
  private _unpacedAttempts = 0;

  private _abortController?: AbortController;
  private _activeReader?: ReadableStreamDefaultReader<Uint8Array>;
  private _activeParser?: SseEventParser;
  private _connectionTimer?: ReturnType<typeof setTimeout>;
  private _errorBodyTimer?: ReturnType<typeof setTimeout>;
  private _readTimeoutTimer?: ReturnType<typeof setTimeout>;
  private _reconnectTimer?: ReturnType<typeof setTimeout>;
  private _batchTimer?: ReturnType<typeof setTimeout>;
  private _batchBuffer: SseEvent[] = [];
  /** Flushed batches waiting for `_deliverBatches()`, oldest first. */
  private _pendingBatches: SseEvent[][] = [];
  private _isDelivering = false;

  private _wasRunningBeforeNetworkLoss = false;
  private _reconnectStrategy = new SseReconnectStrategy();

  // === Stats tracking ===
  private _rawBytesReceived = 0;
  private _totalBytesReceived = 0;
  private _chunksReceived = 0;
  private _lastStatusCode?: number;
  private _totalEventsReceived = 0;
  private _commentsReceived = 0;
  private _linesParsed = 0;
  private _parseErrors = 0;
  private _serverRetryDelayMs?: number;
  private _connectedAt?: number;
  private _timeToFirstByteMs?: number;
  private _lastEventTime?: number;
  private _lastHeartbeatTime?: number;
  private _lastActivityTime = 0;
  private _maxEventGapMs = 0;
  private _peakBufferedEvents = 0;
  private _bufferFlushCount = 0;
  private _bufferOverflowCount = 0;
  private _connectionAttempts = 0;
  private _reconnectCount = 0;
  private _lastReconnectDelayMs?: number;
  private _disconnectReason?: SseDisconnectReason;
  private _lastErrorTime?: number;
  private _lastErrorCode?: string;

  private _removeNetworkListeners?: () => void;

  constructor(dispatchEvents: (events: SseEvent[]) => void = () => {}) {
    this._dispatchEvents = dispatchEvents;
  }

  setDispatchEvents(dispatchEvents: (events: SseEvent[]) => void): void {
    this._dispatchEvents = dispatchEvents;
  }

  setup(
    config: SseConfig,
    onBeforeRequest?: () => Promise<Record<string, string>>
  ): void {
    this._config = config;
    this._onBeforeRequest = onBeforeRequest;
    this._staticHeaders = config.headers ?? {};
    this._wasRunningBeforeNetworkLoss = false;

    this._lastProcessedId = findLastEventIdHeader(config.headers);

    this._reconnectStrategy.configure(
      config.retryIntervalMs,
      config.maxRetryIntervalMs,
      config.jitterFactor,
      config.maxReconnectAttempts,
      config.minStableConnectionMs
    );

    if (config.monitorNetwork !== false) {
      this._setupNetworkListeners();
    } else {
      this._teardownNetworkListeners();
    }
  }

  start(): void {
    if (!this._config) {
      throw new Error(
        '[FetchSseDriver] Cannot start: driver is not configured. Call setup() first.'
      );
    }
    if (this._isRunning) {
      // Immediate "Retry Now": replaces the backoff wait, or the reconnect attempt already in flight
      if (this._state === 'reconnecting') {
        this._reconnectStrategy.reset();
        this._consecutiveAuthErrors = 0;
        this._connectionAttemptVersion++;
        this._teardownConnection();
        this._establishConnection(
          this._connectionAttemptVersion,
          this._config,
          true
        );
      }
      return;
    }

    this._isRunning = true;
    this._isReconnecting = false;
    this._wasRunningBeforeNetworkLoss = false;
    this._consecutiveAuthErrors = 0;
    this._reconnectStrategy.reset();
    this._connectionAttemptVersion++;

    this._establishConnection(this._connectionAttemptVersion, this._config);
  }

  stop(): void {
    if (this._isRunning || this._wasRunningBeforeNetworkLoss) {
      this._disconnectReason = 'user_stop';
    }
    this._wasRunningBeforeNetworkLoss = false;
    this._stopInternal(true);
    this._deliverBatches();
  }

  restart(): void {
    if (!this._config) {
      return;
    }
    this._connectedAt = undefined;
    this._teardownConnection();

    this._isRunning = true;
    this._isReconnecting = true;
    this._consecutiveAuthErrors = 0;
    this._reconnectStrategy.reset();
    const attemptVersion = ++this._connectionAttemptVersion;
    this._updateState('reconnecting');
    this._deliverBatches();
    // No-op if a listener has just stopped the driver or started a newer attempt.
    this._establishConnection(attemptVersion, this._config);
  }

  flush(): void {
    this._flushBatch();
    this._deliverBatches();
  }

  getStats(): SseStats {
    return {
      rawBytesReceived: this._rawBytesReceived,
      decompressedBytesReceived: undefined,
      totalBytesReceived: this._totalBytesReceived,
      chunksReceived: this._chunksReceived,
      lastStatusCode: this._lastStatusCode,
      totalEventsReceived: this._totalEventsReceived,
      commentsReceived: this._commentsReceived,
      linesParsed: this._linesParsed,
      parseErrors: this._parseErrors,
      serverRetryDelayMs: this._serverRetryDelayMs,
      connectedAt: this._connectedAt,
      timeToFirstByteMs: this._timeToFirstByteMs,
      lastEventTime: this._lastEventTime,
      lastHeartbeatTime: this._lastHeartbeatTime,
      maxEventGapMs: this._maxEventGapMs,
      eventsBuffered: this._batchBuffer.length,
      peakBufferedEvents: this._peakBufferedEvents,
      bufferFlushCount: this._bufferFlushCount,
      bufferOverflowCount: this._bufferOverflowCount,
      connectionAttempts: this._connectionAttempts,
      reconnectCount: this._reconnectCount,
      lastReconnectDelayMs: this._lastReconnectDelayMs,
      disconnectReason: this._disconnectReason,
      lastErrorTime: this._lastErrorTime,
      lastErrorCode: this._lastErrorCode,
    };
  }

  getState(): SseState {
    return this._state;
  }

  setHeaders(headers: Record<string, string>): void {
    this._staticHeaders = headers;
  }

  setHeartbeatEventsEnabled(enabled: boolean): void {
    this._heartbeatEventsEnabled = enabled;
  }

  setLastProcessedId(id: string): void {
    this._lastProcessedId = id.length > 0 ? id : undefined;
  }

  dispose(): void {
    this.stop();
    // Not empty when dispose() is called from a listener: nothing may be dispatched after it returns.
    this._pendingBatches = [];
    this._teardownNetworkListeners();
  }

  // =========================================================================
  // Internal Connection Engine
  // =========================================================================

  /**
   * A connection attempt is stale when the driver has been stopped, or when a
   * newer attempt (reconnect / restart / stop) has superseded it.
   */
  private _isStale(attemptVersion: number): boolean {
    return (
      !this._isRunning || attemptVersion !== this._connectionAttemptVersion
    );
  }

  private async _establishConnection(
    attemptVersion: number,
    config: SseConfig,
    forceConnecting = false
  ): Promise<void> {
    if (this._isStale(attemptVersion)) {
      return;
    }

    // A listener that restarts on every failure would otherwise block the page when attempts fail before
    // any network I/O (for example an invalid URL): nothing else would hand control back to the browser.
    if (++this._unpacedAttempts > MAX_UNPACED_ATTEMPTS) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (this._isStale(attemptVersion)) return;
    }

    if (forceConnecting || this._state !== 'reconnecting') {
      this._updateState('connecting');
    }
    this._connectionAttempts++;
    const attemptStartTime = Date.now();
    this._timeToFirstByteMs = undefined;
    this._deliverBatches();
    if (this._isStale(attemptVersion)) return;

    // 1. Prepare dynamic headers via interceptor if configured
    let dynamicInterceptorHeaders: Record<string, string> = {};
    if (this._onBeforeRequest) {
      try {
        const timeoutMs = config.connectionTimeoutMs ?? 15000;
        let interceptorTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          dynamicInterceptorHeaders = await Promise.race([
            this._onBeforeRequest(),
            new Promise<Record<string, string>>((_, reject) => {
              interceptorTimer = setTimeout(
                () => reject(new Error('onBeforeRequest interceptor timeout')),
                timeoutMs
              );
            }),
          ]);
        } finally {
          if (interceptorTimer !== undefined) {
            clearTimeout(interceptorTimer);
          }
        }
      } catch (err) {
        if (this._isStale(attemptVersion)) return;

        this._consecutiveAuthErrors++;
        const maxAuthRetries = config.maxAuthRetries ?? 3;
        if (this._consecutiveAuthErrors > maxAuthRetries) {
          this._failAndStop(
            `Auth retry limit reached (${maxAuthRetries}). Stopping.`,
            'auth_limit'
          );
          return;
        }

        this._recordError('interceptor_error');
        const errorMsg = `Interceptor Error: ${
          err instanceof Error ? err.message : String(err)
        }`;
        this._queueEvent({
          type: 'error',
          message: errorMsg,
          reason: 'interceptor_error',
        });
        this._scheduleReconnect(
          true,
          'interceptor_error',
          undefined,
          attemptVersion,
          config
        );
        return;
      }
    }

    if (this._isStale(attemptVersion)) return;

    // URL syntax and protocol validation matching Native (http/https only)
    try {
      const parsedUrl = new URL(
        config.url,
        typeof window !== 'undefined' && window.location
          ? window.location.href
          : 'http://localhost'
      );
      if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        this._failAndStop(`Invalid URL: ${config.url}`, 'invalid_config');
        return;
      }
    } catch {
      this._failAndStop(`Invalid URL: ${config.url}`, 'invalid_config');
      return;
    }

    // 2. Build headers
    const filteredHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(
      overlayHeaders(this._staticHeaders, dynamicInterceptorHeaders)
    )) {
      const lower = k.toLowerCase();
      if (lower !== 'last-event-id' && lower !== 'accept-encoding') {
        filteredHeaders[k] = v;
      }
    }

    const mergedHeaders = overlayHeaders(
      { 'Accept': 'text/event-stream', 'Cache-Control': 'no-cache' },
      filteredHeaders
    );

    if (this._lastProcessedId) {
      mergedHeaders['Last-Event-ID'] = this._lastProcessedId;
    }

    // fetch() rejects a request it cannot build (for example a header value outside Latin-1) with the
    // same TypeError as a network failure. It would fail on every attempt, so report it as a
    // configuration error instead of retrying it forever (Android does the same).
    const invalidHeaders = describeInvalidHeaders(mergedHeaders);
    if (invalidHeaders !== undefined) {
      this._failAndStop(
        `Invalid connection request: ${invalidHeaders}`,
        'invalid_config'
      );
      return;
    }

    const abortController = new AbortController();
    this._abortController = abortController;

    const connectionTimeoutMs = config.connectionTimeoutMs ?? 15000;
    const requestStartTime = Date.now();
    let connectionTimer: ReturnType<typeof setTimeout> | undefined;
    if (connectionTimeoutMs > 0) {
      connectionTimer = setTimeout(() => {
        if (this._connectionTimer === connectionTimer) {
          this._connectionTimer = undefined;
        }
        if (attemptVersion === this._connectionAttemptVersion) {
          this._disconnectReason = 'timeout';
          abortController.abort();
        }
      }, connectionTimeoutMs);
      this._connectionTimer = connectionTimer;
    }

    const method = (config.method ?? 'get').toUpperCase();
    const fetchOptions: RequestInit = {
      method,
      headers: mergedHeaders,
      signal: abortController.signal,
      mode: 'cors',
      credentials: 'same-origin',
    };

    if (method === 'POST' && config.body) {
      fetchOptions.body = config.body;
      const hasContentType = Object.keys(mergedHeaders).some(
        (k) => k.toLowerCase() === 'content-type'
      );
      if (!hasContentType) {
        mergedHeaders['Content-Type'] = 'application/json';
      }
    }

    let response: Response;
    try {
      response = await fetch(config.url, fetchOptions);
    } catch (err) {
      if (connectionTimer !== undefined) {
        clearTimeout(connectionTimer);
        if (this._connectionTimer === connectionTimer) {
          this._connectionTimer = undefined;
        }
      }
      if (this._isStale(attemptVersion)) return;
      this._unpacedAttempts = 0;

      const isAborted = abortController.signal.aborted;
      const errorMsg = isAborted
        ? 'Connection timeout'
        : err instanceof Error
        ? err.message
        : 'Failed to fetch';
      this._disconnectReason = isAborted ? 'timeout' : 'network_error';
      // Only the connection timer aborts a live attempt before it opens.
      const reason = isAborted ? 'connect_timeout' : 'network_error';
      this._recordError(errorMsg);
      this._queueEvent({ type: 'error', message: errorMsg, reason });
      this._scheduleReconnect(true, reason, undefined, attemptVersion, config);
      return;
    }

    if (connectionTimer !== undefined) {
      clearTimeout(connectionTimer);
      if (this._connectionTimer === connectionTimer) {
        this._connectionTimer = undefined;
      }
    }
    if (this._isStale(attemptVersion)) return;
    this._unpacedAttempts = 0;

    const statusCode = response.status;
    this._lastStatusCode = statusCode;

    let errorBody: string | undefined;
    if (statusCode >= 400) {
      errorBody = await this._readBoundedErrorBody(
        response,
        connectionTimeoutMs,
        requestStartTime,
        abortController,
        attemptVersion
      );
      if (this._isStale(attemptVersion)) return;
    }

    // 3. HTTP Validation Rules matching Native (WHATWG SSE Section 9.1)
    // 3a. HTTP 200 OK: Content-Type MIME type MUST be text/event-stream
    if (statusCode === 200) {
      const contentType = response.headers.get('Content-Type') ?? '';
      const semiIdx = contentType.indexOf(';');
      const mimeType = (
        semiIdx === -1 ? contentType : contentType.slice(0, semiIdx)
      )
        .trim()
        .toLowerCase();
      if (mimeType !== 'text/event-stream') {
        this._disconnectReason = 'server_error';
        this._failAndStop(
          `Invalid Content-Type: expected text/event-stream but received '${contentType}'. Stopping.`,
          'invalid_response',
          statusCode
        );
        return;
      }
    } else if (statusCode === 204) {
      // 3b. HTTP 204 No Content is fatal per WHATWG SSE spec
      this._disconnectReason = 'server_error';
      this._failAndStop(
        'Server sent HTTP 204 No Content. Stopping.',
        'invalid_response',
        statusCode
      );
      return;
    } else if (statusCode === 401 || statusCode === 403) {
      // NOTE: 403 is retried through onBeforeRequest on purpose. RFC 9110 §15.5.4: a client SHOULD NOT
      // repeat the request with the same credentials but MAY repeat it with new or different ones, and
      // gateways commonly answer 403 for expired tokens. Without an interceptor a 403 fails immediately.
      // 3c. HTTP 401/403 Auth errors
      const maxAuthRetries = config.maxAuthRetries ?? 3;
      if (!this._onBeforeRequest) {
        this._disconnectReason = 'server_error';
        this._failAndStop(
          `Auth Error (${statusCode}) - No interceptor provided. Stopping.`,
          'auth_error',
          statusCode,
          errorBody
        );
        return;
      }

      this._consecutiveAuthErrors++;
      if (this._consecutiveAuthErrors > maxAuthRetries) {
        this._disconnectReason = 'server_error';
        this._failAndStop(
          `Auth Error (${statusCode}) - Retry limit reached (${maxAuthRetries}). Stopping.`,
          'auth_limit',
          statusCode,
          errorBody
        );
        return;
      }

      this._recordError(String(statusCode));
      this._queueEvent({
        type: 'error',
        statusCode,
        message: `Auth Error (${statusCode}) - Retry ${this._consecutiveAuthErrors}/${maxAuthRetries}. Refreshing token...`,
        reason: 'auth_error',
        ...(errorBody !== undefined ? { data: errorBody } : {}),
      });
      this._scheduleReconnect(
        true,
        'auth_error',
        undefined,
        attemptVersion,
        config
      );
      return;
    } else if (statusCode === 408) {
      // 3d. Request Timeout: Recoverable per WHATWG SSE and Native specs
      this._disconnectReason = 'server_error';
      this._recordError('408');
      this._queueEvent({
        type: 'error',
        statusCode: 408,
        message: 'HTTP 408',
        reason: 'http_error',
        ...(errorBody !== undefined ? { data: errorBody } : {}),
      });
      this._scheduleReconnect(
        true,
        'http_error',
        undefined,
        attemptVersion,
        config
      );
      return;
    } else if (statusCode === 429 || statusCode === 503) {
      // 3e. Rate limit / Service unavailable: Honor Retry-After
      const retryAfterHeader = response.headers.get('Retry-After');
      const rawRetryAfterMs = this._parseRetryAfterHeader(retryAfterHeader);
      this._disconnectReason = 'server_error';
      this._recordError(String(statusCode));

      if (rawRetryAfterMs !== undefined) {
        const maxIntervalMs = config.maxRetryIntervalMs ?? 30000;
        const boundedRetryMs = Math.max(
          0,
          Math.min(rawRetryAfterMs, maxIntervalMs)
        );
        const jitter = 500 + Math.floor(Math.random() * 1001); // 0.5s - 1.5s matching Native
        const totalDelayMs = Math.max(1000, boundedRetryMs + jitter);

        this._queueEvent({
          type: 'error',
          statusCode,
          retry: totalDelayMs,
          message: `Retry-After received: ${Math.round(totalDelayMs / 1000)}s`,
          reason: 'http_error',
          ...(errorBody !== undefined ? { data: errorBody } : {}),
        });
        this._scheduleReconnect(
          true,
          'http_error',
          totalDelayMs,
          attemptVersion,
          config
        );
        return;
      }

      if (statusCode === 429) {
        this._queueEvent({
          type: 'error',
          statusCode: 429,
          message: 'Rate Limited (429). Retrying with backoff...',
          reason: 'http_error',
          ...(errorBody !== undefined ? { data: errorBody } : {}),
        });
        this._scheduleReconnect(
          true,
          'http_error',
          undefined,
          attemptVersion,
          config
        );
        return;
      }

      this._queueEvent({
        type: 'error',
        statusCode,
        message: `HTTP ${statusCode}`,
        reason: 'http_error',
        ...(errorBody !== undefined ? { data: errorBody } : {}),
      });
      this._scheduleReconnect(
        true,
        'http_error',
        undefined,
        attemptVersion,
        config
      );
      return;
    } else if (statusCode >= 400 && statusCode <= 499) {
      // 3f. Fatal client error (e.g. 400 Bad Request, 404 Not Found, 405 Method Not Allowed)
      this._disconnectReason = 'server_error';
      const bodyPreview = formatErrorBodyPreview(errorBody);
      const fatalMessage = bodyPreview
        ? `Fatal Error (${statusCode}): ${bodyPreview}`
        : `Fatal Error (${statusCode}). Stopping.`;
      this._failAndStop(fatalMessage, 'http_error', statusCode, errorBody);
      return;
    } else if (statusCode >= 500) {
      // 3g. Server error: Recoverable
      this._disconnectReason = 'server_error';
      this._recordError(String(statusCode));
      const bodyPreview = formatErrorBodyPreview(errorBody);
      const errorMsg = bodyPreview
        ? `Server Error (${statusCode}): ${bodyPreview}`
        : `Server Error (${statusCode})`;
      this._queueEvent({
        type: 'error',
        statusCode,
        message: errorMsg,
        reason: 'http_error',
        ...(errorBody !== undefined ? { data: errorBody } : {}),
      });
      this._scheduleReconnect(
        true,
        'http_error',
        undefined,
        attemptVersion,
        config
      );
      return;
    } else {
      // Any other non-200 status code (e.g. 201 Created, 202, 3xx) is fatal per WHATWG SSE Section 9.1
      this._disconnectReason = 'server_error';
      this._failAndStop(
        `HTTP ${statusCode} is not a valid SSE response. Stopping.`,
        'invalid_response',
        statusCode
      );
      return;
    }

    if (!response.body) {
      this._failAndStop(
        'Response body is null. ReadableStream is not supported.',
        'invalid_response',
        statusCode
      );
      return;
    }

    // 4. Connection established successfully
    this._reconnectStrategy.markSessionOpened(monotonicNowMs());
    this._consecutiveAuthErrors = 0;
    if (this._isReconnecting) {
      this._reconnectCount++;
      this._isReconnecting = false;
    }
    this._connectedAt = Date.now();
    this._updateState('open');
    this._pushEvent({ type: 'open', statusCode });
    if (this._isStale(attemptVersion)) return;

    // 5. Initialize streaming reader and parser
    const parser = new SseEventParser(this, this._lastProcessedId);
    this._activeParser = parser;
    const reader = response.body.getReader();
    this._activeReader = reader;
    const decoder = new TextDecoder('utf-8');

    // 6. Setup idle read timeout
    this._resetReadTimeout(attemptVersion, config);

    try {
      while (!this._isStale(attemptVersion)) {
        const { value, done } = await reader.read();

        if (this._isStale(attemptVersion)) {
          break;
        }

        if (done) {
          const tail = decoder.decode();
          if (tail) {
            parser.feed(tail);
          }
          parser.endOfStream();
          break;
        }

        if (value) {
          if (this._timeToFirstByteMs === undefined) {
            this._timeToFirstByteMs = Date.now() - attemptStartTime;
          }
          this._rawBytesReceived += value.byteLength;
          this._chunksReceived++;
          this._resetReadTimeout(attemptVersion, config);

          const text = decoder.decode(value, { stream: true });
          parser.feed(text);
        }
      }
    } catch (readErr) {
      if (this._isStale(attemptVersion)) return;
      const isAborted = abortController.signal.aborted;
      if (!isAborted) {
        const errorMsg =
          readErr instanceof Error ? readErr.message : 'Read error';
        this._disconnectReason = 'network_error';
        this._recordError(errorMsg);
        this._queueEvent({
          type: 'error',
          message: errorMsg,
          reason: 'network_error',
        });
        this._scheduleReconnect(
          true,
          'network_error',
          undefined,
          attemptVersion,
          config
        );
        return;
      }
    } finally {
      this._clearReadTimeout();
    }

    if (this._isStale(attemptVersion)) return;

    // Clean disconnect from server
    this._scheduleReconnect(
      false,
      'server_closed',
      undefined,
      attemptVersion,
      config
    );
  }

  // =========================================================================
  // Reconnect & Teardown Helpers
  // =========================================================================

  /** Ends the attempt and arms the next one, then delivers the events queued so far (callers queue their `error`). */
  private _scheduleReconnect(
    isError: boolean,
    reason: SseEventReason,
    fixedDelayMs: number | undefined,
    attemptVersion: number,
    config: SseConfig
  ): void {
    if (this._isStale(attemptVersion)) return;

    // A session that closed before proving stable is backed off like an error, even on a clean EOF.
    const stable = this._reconnectStrategy.settleSession(monotonicNowMs());
    const effectiveIsError = isError || !stable;

    if (this._reconnectStrategy.hasReachedMaxAttempts()) {
      this._failAndStop(
        `Max reconnection attempts reached (${this._reconnectStrategy.maxReconnectAttempts}).`,
        'max_reconnect_attempts'
      );
      return;
    }

    let delay: number;
    if (fixedDelayMs !== undefined) {
      this._reconnectStrategy.recordAttempt();
      delay = fixedDelayMs;
    } else {
      delay = this._reconnectStrategy.nextDelayMs(effectiveIsError);
    }

    this._lastReconnectDelayMs = delay;
    this._connectionAttemptVersion++;
    const newVersion = this._connectionAttemptVersion;

    this._isReconnecting = true;
    this._updateState('reconnecting', reason);
    this._cleanupTransport();

    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = undefined;
      if (!this._isStale(newVersion)) {
        this._establishConnection(newVersion, config);
      }
    }, delay);
    this._deliverBatches();
  }

  /** Queues its events; the caller delivers them once its own transition is complete. */
  private _stopInternal(emitClosed: boolean): void {
    this._connectedAt = undefined;
    this._isRunning = false;
    this._isReconnecting = false;
    this._wasRunningBeforeNetworkLoss = false;
    this._reconnectStrategy.reset();
    this._connectionAttemptVersion++;

    this._teardownConnection();

    if (emitClosed && this._state !== 'failed') {
      this._updateState('closed');
    }
  }

  private _failAndStop(
    message: string,
    reason: SseEventReason,
    statusCode?: number,
    data?: string
  ): void {
    this._recordError(statusCode !== undefined ? String(statusCode) : reason);
    this._queueEvent({
      type: 'error',
      message,
      statusCode,
      reason,
      ...(data !== undefined ? { data } : {}),
    });
    this._updateState('failed', reason);
    this._stopInternal(false);
    this._deliverBatches();
  }

  private _teardownConnection(): void {
    this._cleanupTimers();
    this._cleanupTransport();
    this._flushBatch();
  }

  private _cleanupTransport(): void {
    if (this._activeParser) {
      this._activeParser.abort();
      this._activeParser = undefined;
    }
    if (this._activeReader) {
      try {
        this._activeReader.cancel().catch(() => {});
      } catch {
        // Ignore reader cancellation errors
      }
      this._activeReader = undefined;
    }
    if (this._abortController) {
      try {
        this._abortController.abort();
      } catch {
        // Ignore abort errors
      }
      this._abortController = undefined;
    }
  }

  private async _readBoundedErrorBody(
    response: Response,
    connectionTimeoutMs: number,
    requestStartTime: number,
    abortController: AbortController,
    attemptVersion: number
  ): Promise<string | undefined> {
    const effectiveTimeoutMs =
      connectionTimeoutMs > 0 ? connectionTimeoutMs : 15000;
    const remainingTimeoutMs = Math.max(
      0,
      effectiveTimeoutMs - (Date.now() - requestStartTime)
    );
    if (remainingTimeoutMs <= 0) {
      try {
        response.body?.cancel?.().catch(() => {});
      } catch {
        // Ignore cancellation errors
      }
      return undefined;
    }

    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      this._activeReader = reader;
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      let timedOut = false;

      let streamTimer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<{ value: undefined; done: true }>(
        (resolve) => {
          streamTimer = setTimeout(() => {
            if (this._errorBodyTimer === streamTimer) {
              this._errorBodyTimer = undefined;
            }
            timedOut = true;
            resolve({ value: undefined, done: true });
            try {
              reader.cancel().catch(() => {});
            } catch {
              // Ignore reader cancellation errors
            }
            try {
              abortController.abort();
            } catch {
              // Ignore abort errors
            }
          }, remainingTimeoutMs);
          this._errorBodyTimer = streamTimer;
        }
      );

      try {
        while (
          totalBytes < MAX_ERROR_BODY_BYTES &&
          !timedOut &&
          !this._isStale(attemptVersion)
        ) {
          const { value, done } = await Promise.race([
            reader.read(),
            timeoutPromise,
          ]);
          if (timedOut || this._isStale(attemptVersion) || done) {
            break;
          }
          if (value && value.byteLength > 0) {
            const remaining = MAX_ERROR_BODY_BYTES - totalBytes;
            const slice =
              value.byteLength > remaining
                ? value.subarray(0, remaining)
                : value;
            chunks.push(slice);
            totalBytes += slice.byteLength;
          }
        }
      } catch {
        // Preserve already-buffered partial error body bytes before disconnect/abort
      } finally {
        if (streamTimer !== undefined) {
          clearTimeout(streamTimer);
          if (this._errorBodyTimer === streamTimer) {
            this._errorBodyTimer = undefined;
          }
        }
        if (this._activeReader === reader) {
          this._activeReader = undefined;
        }
        try {
          reader.cancel().catch(() => {});
        } catch {
          // Ignore reader cancellation errors
        }
        try {
          reader.releaseLock();
        } catch {
          // Ignore releaseLock errors
        }
      }

      if (this._isStale(attemptVersion) || totalBytes === 0) {
        return undefined;
      }

      let combined: Uint8Array;
      if (chunks.length === 1 && chunks[0]) {
        combined = chunks[0];
      } else {
        combined = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          combined.set(chunk, offset);
          offset += chunk.byteLength;
        }
      }
      const decoded = new TextDecoder('utf-8').decode(combined);
      return decoded.length > 0 ? decoded : undefined;
    }

    // Fallback for environments without ReadableStream body support
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const fallbackTimeoutPromise = new Promise<undefined>((resolve) => {
      fallbackTimer = setTimeout(() => {
        if (this._errorBodyTimer === fallbackTimer) {
          this._errorBodyTimer = undefined;
        }
        resolve(undefined);
        try {
          abortController.abort();
        } catch {
          // Ignore abort errors
        }
      }, remainingTimeoutMs);
      this._errorBodyTimer = fallbackTimer;
    });

    let raw: string | undefined;
    try {
      raw = await Promise.race([response.text(), fallbackTimeoutPromise]);
    } catch {
      // Ignore body reading error
    } finally {
      if (fallbackTimer !== undefined) {
        clearTimeout(fallbackTimer);
        if (this._errorBodyTimer === fallbackTimer) {
          this._errorBodyTimer = undefined;
        }
      }
    }

    if (this._isStale(attemptVersion) || !raw) {
      return undefined;
    }
    const encoded = new TextEncoder().encode(raw);
    const bounded =
      encoded.byteLength > MAX_ERROR_BODY_BYTES
        ? encoded.subarray(0, MAX_ERROR_BODY_BYTES)
        : encoded;
    const decoded = new TextDecoder('utf-8').decode(bounded);
    return decoded.length > 0 ? decoded : undefined;
  }

  private _cleanupTimers(): void {
    if (this._connectionTimer) {
      clearTimeout(this._connectionTimer);
      this._connectionTimer = undefined;
    }
    if (this._errorBodyTimer) {
      clearTimeout(this._errorBodyTimer);
      this._errorBodyTimer = undefined;
    }
    if (this._readTimeoutTimer) {
      clearTimeout(this._readTimeoutTimer);
      this._readTimeoutTimer = undefined;
    }
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = undefined;
    }
  }

  private _resetReadTimeout(
    attemptVersion: number,
    config: SseConfig = this._config!
  ): void {
    this._clearReadTimeout();
    const readTimeoutMs = config.readTimeoutMs ?? 300000;
    if (readTimeoutMs <= 0) return;

    this._readTimeoutTimer = setTimeout(() => {
      this._readTimeoutTimer = undefined;
      if (!this._isStale(attemptVersion)) {
        this._disconnectReason = 'timeout';
        const errorMsg = 'Read timeout';
        this._recordError(errorMsg);
        this._queueEvent({
          type: 'error',
          message: errorMsg,
          reason: 'read_timeout',
        });
        this._scheduleReconnect(
          true,
          'read_timeout',
          undefined,
          attemptVersion,
          config
        );
      }
    }, readTimeoutMs);
  }

  private _clearReadTimeout(): void {
    if (this._readTimeoutTimer) {
      clearTimeout(this._readTimeoutTimer);
      this._readTimeoutTimer = undefined;
    }
  }

  /** Queues the `state` event; the caller delivers it once its own transition is complete. */
  private _updateState(newState: SseState, reason?: SseEventReason): void {
    const hasNewReconnectReason =
      newState === 'reconnecting' &&
      reason !== undefined &&
      reason !== this._lastEmittedStateReason;
    if (this._state === newState && !hasNewReconnectReason) {
      if (newState === 'reconnecting' && reason === undefined) {
        this._lastEmittedStateReason = undefined;
      }
      return;
    }
    this._state = newState;
    this._lastEmittedStateReason = reason;
    this._queueEvent({
      type: 'state',
      state: newState,
      ...(reason !== undefined ? { reason } : {}),
    });
    this._flushBatch();
  }

  /**
   * `code` is the HTTP status when the server answered, the transport's own message for a transport
   * failure, and the `reason` for an error the driver raises itself (same rule on iOS and Android).
   */
  private _recordError(code: string): void {
    this._lastErrorTime = Date.now();
    this._lastErrorCode = code;
  }

  private _parseRetryAfterHeader(value: string | null): number | undefined {
    if (!value) return undefined;
    const trimmed = value.trim();
    if (/^[0-9]+$/.test(trimmed)) {
      const seconds = parseInt(trimmed, 10);
      return seconds * 1000;
    }
    const timestamp = Date.parse(trimmed);
    if (!Number.isNaN(timestamp)) {
      const diff = timestamp - Date.now();
      return Math.max(diff, 1000);
    }
    return undefined;
  }

  // =========================================================================
  // Batching & Dispatching
  // =========================================================================

  /** Queues an event that is not part of a longer transition and delivers what is due. */
  private _pushEvent(event: SseEvent): void {
    this._queueEvent(event);
    this._deliverBatches();
  }

  /**
   * Adds an event to the current batch without running any listener. A transition queues all its events,
   * finishes its own bookkeeping, and only then calls `_deliverBatches()`, so a listener that calls
   * `start()`, `restart()` or `stop()` never acts on a half-finished transition.
   */
  private _queueEvent(event: SseEvent): void {
    const batchingIntervalMs = this._config?.batchingIntervalMs ?? 0;
    const maxBufferSize = resolveMaxBufferSize(this._config?.maxBufferSize);

    this._batchBuffer.push(event);
    if (this._batchBuffer.length > this._peakBufferedEvents) {
      this._peakBufferedEvents = this._batchBuffer.length;
    }

    if (batchingIntervalMs <= 0) {
      this._flushBatch();
    } else if (this._batchBuffer.length >= maxBufferSize) {
      this._bufferOverflowCount++;
      this._flushBatch();
    } else if (!this._batchTimer) {
      this._batchTimer = setTimeout(() => {
        this._batchTimer = undefined;
        this._flushBatch();
        this._deliverBatches();
      }, batchingIntervalMs);
    }
  }

  /** Closes the current batch and queues it for `_deliverBatches()`. */
  private _flushBatch(): void {
    this._cancelBatchTimer();
    if (this._batchBuffer.length === 0) return;

    this._bufferFlushCount++;
    const batch = this._batchBuffer;
    this._batchBuffer = [];

    this._pendingBatches.push(batch);
  }

  /**
   * Hands the queued batches to the client in order. Not re-entrant: batches queued by a listener are
   * delivered after the one in progress. May run listeners, so callers must re-check `_isStale()` after it.
   */
  private _deliverBatches(): void {
    if (this._isDelivering) return;
    this._isDelivering = true;
    try {
      let batch: SseEvent[] | undefined;
      while ((batch = this._pendingBatches.shift()) !== undefined) {
        this._dispatchEvents(batch);
      }
    } finally {
      this._isDelivering = false;
    }
  }

  private _cancelBatchTimer(): void {
    if (this._batchTimer) {
      clearTimeout(this._batchTimer);
      this._batchTimer = undefined;
    }
  }

  private _recordActivity(now: number): void {
    if (this._lastActivityTime > 0) {
      const gap = now - this._lastActivityTime;
      if (gap > this._maxEventGapMs) {
        this._maxEventGapMs = gap;
      }
    }
    this._lastActivityTime = now;
  }

  // =========================================================================
  // SseEventParserDelegate Implementation
  // =========================================================================

  onEvent(
    id: string | undefined,
    type: string | undefined,
    data: string
  ): void {
    if (!this._isRunning) return;
    this._reconnectStrategy.markDataReceived();
    const now = Date.now();
    this._lastEventTime = now;
    this._recordActivity(now);

    const eventType = type ?? 'message';
    const encodedDataSize = getUtf8ByteCount(data);
    const eventTypeSize =
      eventType === 'message' ? 0 : getUtf8ByteCount(eventType);
    this._totalBytesReceived += encodedDataSize + eventTypeSize;

    this._totalEventsReceived++;

    this._pushEvent({
      type: 'message',
      data,
      ...(id !== undefined ? { id } : {}),
      ...(type !== undefined ? { event: type } : {}),
    });
  }

  onComment(comment: string): void {
    if (!this._isRunning) return;
    const now = Date.now();
    this._lastHeartbeatTime = now;
    this._recordActivity(now);
    this._totalBytesReceived += getUtf8ByteCount(comment);
    this._commentsReceived++;

    if (!this._heartbeatEventsEnabled) return;
    this._pushEvent({
      type: 'heartbeat',
      message: comment,
    });
  }

  onRetry(retryMs: number): void {
    if (!this._isRunning) return;
    this._serverRetryDelayMs = retryMs;
    this._reconnectStrategy.updateRetryInterval(retryMs);
  }

  onIdUpdate(id: string | undefined): void {
    if (!this._isRunning) return;
    if (id !== undefined && id !== this._lastProcessedId) {
      this._totalBytesReceived += getUtf8ByteCount(id);
    }
    this._lastProcessedId = id;
  }

  onParseError(error: Error): void {
    if (!this._isRunning) return;
    this._parseErrors++;
    this._disconnectReason = 'parser_error';
    this._failAndStop(`SSE parser error: ${error.message}`, 'parser_error');
  }

  onLinesParsed(count: number): void {
    if (!this._isRunning) return;
    this._linesParsed += count;
  }

  // =========================================================================
  // Network Monitoring
  // =========================================================================

  private _setupNetworkListeners(): void {
    if (
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function' ||
      this._removeNetworkListeners !== undefined
    )
      return;

    const offlineListener = () => {
      if (this._isRunning) {
        this._wasRunningBeforeNetworkLoss = true;
        this._disconnectReason = 'network_error';
        this._connectionAttemptVersion++;
        this._teardownConnection();
        this._updateState('paused');
        this._isRunning = false;
        this._deliverBatches();
      }
    };

    const onlineListener = () => {
      if (this._wasRunningBeforeNetworkLoss) {
        this._wasRunningBeforeNetworkLoss = false;
        this.start();
      }
    };

    const target: EventTarget = window;
    target.addEventListener('offline', offlineListener);
    target.addEventListener('online', onlineListener);
    this._removeNetworkListeners = () => {
      target.removeEventListener('offline', offlineListener);
      target.removeEventListener('online', onlineListener);
    };
  }

  private _teardownNetworkListeners(): void {
    if (
      typeof window === 'undefined' ||
      typeof window.removeEventListener !== 'function' ||
      !this._removeNetworkListeners
    )
      return;
    this._removeNetworkListeners();
    this._removeNetworkListeners = undefined;
  }
}
