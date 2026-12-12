import type { AnyMap } from 'react-native-nitro-modules';
import type { NitroSse } from './NitroSse.nitro';
import type {
  SseClient,
  SseClientOptions,
  SseConfig,
  SseEvent,
  SseListener,
  SseStats,
  SseState,
} from './SseInterface';
import { MockSseEngine } from './MockSseEngine';
import {
  type SseDriver,
  NativeDriver,
  MockReplaceDriver,
  MockInjectDriver,
} from './SseDriver';
import {
  NitroSseValidationError,
  NitroSseDisposedError,
  NitroSseStateError,
} from './NitroSseError';
import {
  devWarn,
  isDevEnvironment,
  logError,
  UnhandledSseErrorReporter,
} from './SseConsoleLogger';

/**
 * Sanitizes HTTP headers by stripping carriage returns, newlines, null bytes,
 * converting non-string values to strings, and pruning null/undefined values.
 */
export function sanitizeHeaders(
  headers?: Record<string, unknown>
): Record<string, string> {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    return {};
  }
  const clean: Record<string, string> = {};
  for (const [key, rawValue] of Object.entries(headers)) {
    if (rawValue === null || rawValue === undefined) continue;
    const cleanKey = String(key)
      .replace(/[\r\n\0]+/g, '')
      .trim();
    if (!cleanKey) continue;
    const cleanVal = String(rawValue).replace(/[\r\n\0]+/g, '');
    clean[cleanKey] = cleanVal;
  }
  return clean;
}

const SENSITIVE_HEADER_REGEX =
  /^(authorization|cookie|proxy-authorization|x-api-key|api-key)$/i;

/**
 * Checks whether a URL points to a loopback/local address (localhost, 127.0.0.1, [::1]).
 */
function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname.toLowerCase();
    return (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '[::1]' ||
      hostname === '::1' ||
      hostname === '10.0.2.2' ||
      hostname === '10.0.3.3' ||
      hostname.endsWith('.localhost')
    );
  } catch {
    const lower = url.toLowerCase();
    return (
      lower.includes('://localhost') ||
      lower.includes('://127.0.0.1') ||
      lower.includes('://[::1]') ||
      lower.includes('://10.0.2.2') ||
      lower.includes('://10.0.3.3')
    );
  }
}

/**
 * Warns in development when credential headers are transmitted over insecure cleartext HTTP (non-loopback).
 */
export function warnInsecureCredentials(
  url?: string,
  headers?: Record<string, unknown>
): boolean {
  if (!isDevEnvironment()) return false;
  if (
    !url ||
    typeof url !== 'string' ||
    !headers ||
    typeof headers !== 'object'
  )
    return false;

  const trimmedUrl = url.trim();
  const lowerUrl = trimmedUrl.toLowerCase();
  if (lowerUrl.startsWith('http://') && !isLoopbackUrl(trimmedUrl)) {
    const hasSensitiveHeader = Object.keys(headers).some((key) =>
      SENSITIVE_HEADER_REGEX.test(key.trim())
    );
    if (hasSensitiveHeader) {
      devWarn(
        `[NitroSse] Security Warning: Sensitive credential header(s) detected over an insecure, unencrypted HTTP connection ("${trimmedUrl}"). Transmitting credentials over plaintext HTTP is vulnerable to interception and token theft. Use HTTPS in production.`
      );
      return true;
    }
  }
  return false;
}

/**
 * Defensively validates and normalizes the SSE configuration object.
 * Throws NitroSseValidationError if essential requirements (e.g. valid URL) are violated.
 * Clamps numeric properties to safe boundaries and warns in __DEV__.
 */
export function validateConfig(config: SseClientOptions): SseClientOptions {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new NitroSseValidationError(
      '[NitroSse] Invalid config: Expected a configuration object.',
      'INVALID_CONFIG',
      { received: config }
    );
  }

  const rawUrl: unknown = config.url;
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new NitroSseValidationError(
      "[NitroSse] Invalid config: 'url' must be a non-empty string.",
      'INVALID_CONFIG',
      { received: rawUrl }
    );
  }

  const trimmedUrl = config.url.trim();
  const lowerUrl = trimmedUrl.toLowerCase();
  if (
    // eslint-disable-next-line no-script-url
    lowerUrl.startsWith('javascript:') ||
    lowerUrl.startsWith('data:') ||
    lowerUrl.startsWith('file:') ||
    lowerUrl.startsWith('ftp:') ||
    lowerUrl.startsWith('ws:') ||
    lowerUrl.startsWith('wss:')
  ) {
    const isWs = lowerUrl.startsWith('ws:') || lowerUrl.startsWith('wss:');
    const reason = isWs
      ? `Unsupported protocol (WebSocket "${trimmedUrl}"). SSE requires HTTP or HTTPS.`
      : `Unsupported protocol in URL "${trimmedUrl}". SSE requires HTTP or HTTPS.`;
    throw new NitroSseValidationError(
      `[NitroSse] Invalid config: ${reason}`,
      'INVALID_CONFIG',
      { url: trimmedUrl }
    );
  }

  if (!lowerUrl.startsWith('http://') && !lowerUrl.startsWith('https://')) {
    devWarn(
      `[NitroSse] URL "${trimmedUrl}" does not start with http:// or https://. Ensure it is an absolute URL; relative paths will fail on native.`
    );
  }

  if (config.headers !== undefined) {
    if (
      !config.headers ||
      typeof config.headers !== 'object' ||
      Array.isArray(config.headers)
    ) {
      throw new NitroSseValidationError(
        "[NitroSse] Invalid config: 'headers' must be an object of key-value pairs.",
        'INVALID_CONFIG',
        { received: config.headers }
      );
    }
    warnInsecureCredentials(
      trimmedUrl,
      config.headers as Record<string, unknown>
    );
  }

  let lowerMethod: 'get' | 'post' | undefined;
  if (config.method !== undefined) {
    if (typeof config.method !== 'string') {
      throw new NitroSseValidationError(
        `[NitroSse] Invalid config: 'method' must be a string ('get' or 'post').`,
        'INVALID_CONFIG',
        { received: config.method }
      );
    }
    const lm = config.method.toLowerCase();
    if (lm === 'get' || lm === 'post') {
      lowerMethod = lm;
    } else {
      throw new NitroSseValidationError(
        `[NitroSse] Invalid config: 'method' must be 'get' or 'post', received '${config.method}'.`,
        'INVALID_CONFIG',
        { received: config.method }
      );
    }
  }

  if (
    config.onBeforeRequest !== undefined &&
    typeof config.onBeforeRequest !== 'function'
  ) {
    throw new NitroSseValidationError(
      "[NitroSse] Invalid config: 'onBeforeRequest' must be a function.",
      'INVALID_CONFIG',
      { received: typeof config.onBeforeRequest }
    );
  }

  let connectionTimeoutMs = config.connectionTimeoutMs;
  if (connectionTimeoutMs !== undefined) {
    if (!Number.isFinite(connectionTimeoutMs) || connectionTimeoutMs < 0) {
      devWarn(
        `[NitroSse] Invalid connectionTimeoutMs (${connectionTimeoutMs}). Resetting to default 15000.`
      );
      connectionTimeoutMs = 15000;
    }
  }

  let readTimeoutMs = config.readTimeoutMs;
  if (readTimeoutMs !== undefined) {
    if (!Number.isFinite(readTimeoutMs) || readTimeoutMs <= 0) {
      devWarn(
        `[NitroSse] Invalid readTimeoutMs (${readTimeoutMs}). Resetting to default 300000.`
      );
      readTimeoutMs = 300000;
    }
  }

  let batchingIntervalMs = config.batchingIntervalMs;
  if (batchingIntervalMs !== undefined) {
    if (!Number.isFinite(batchingIntervalMs) || batchingIntervalMs < 0) {
      devWarn(
        `[NitroSse] Invalid batchingIntervalMs (${batchingIntervalMs}). Clamping to 0.`
      );
      batchingIntervalMs = 0;
    }
  }

  let maxBufferSize = config.maxBufferSize;
  if (maxBufferSize !== undefined) {
    if (!Number.isFinite(maxBufferSize) || maxBufferSize <= 0) {
      devWarn(
        `[NitroSse] Invalid maxBufferSize (${maxBufferSize}). Resetting to default 1000.`
      );
      maxBufferSize = 1000;
    }
  }

  let retryIntervalMs = config.retryIntervalMs;
  let maxRetryIntervalMs = config.maxRetryIntervalMs;
  if (retryIntervalMs !== undefined) {
    if (!Number.isFinite(retryIntervalMs) || retryIntervalMs < 0) {
      retryIntervalMs = 1000;
    }
  }
  if (maxRetryIntervalMs !== undefined) {
    if (!Number.isFinite(maxRetryIntervalMs) || maxRetryIntervalMs < 0) {
      maxRetryIntervalMs = 30000;
    }
  }
  if (
    retryIntervalMs !== undefined &&
    maxRetryIntervalMs !== undefined &&
    retryIntervalMs > maxRetryIntervalMs
  ) {
    devWarn(
      `[NitroSse] retryIntervalMs (${retryIntervalMs}) cannot exceed maxRetryIntervalMs (${maxRetryIntervalMs}). Clamping retryIntervalMs.`
    );
    retryIntervalMs = maxRetryIntervalMs;
  }
  if (retryIntervalMs !== undefined && retryIntervalMs < 1000) {
    devWarn(
      `[NitroSse] retryIntervalMs (${retryIntervalMs}ms) is below the 1000ms minimum reconnect floor enforced across all platforms. Effective reconnect delays will be at least 1000ms.`
    );
  }
  if (maxRetryIntervalMs !== undefined && maxRetryIntervalMs < 1000) {
    devWarn(
      `[NitroSse] maxRetryIntervalMs (${maxRetryIntervalMs}ms) is below the 1000ms minimum reconnect floor enforced across all platforms. Effective reconnect delays will be at least 1000ms.`
    );
  }

  let jitterFactor = config.jitterFactor;
  if (jitterFactor !== undefined) {
    if (
      !Number.isFinite(jitterFactor) ||
      jitterFactor < 0 ||
      jitterFactor > 1
    ) {
      devWarn(
        `[NitroSse] Invalid jitterFactor (${jitterFactor}). Clamping between 0.0 and 1.0.`
      );
      jitterFactor = Math.max(
        0,
        Math.min(1, Number.isFinite(jitterFactor) ? jitterFactor : 0.5)
      );
    }
  }

  let maxReconnectAttempts = config.maxReconnectAttempts;
  if (maxReconnectAttempts !== undefined) {
    if (!Number.isFinite(maxReconnectAttempts) || maxReconnectAttempts < -1) {
      devWarn(
        `[NitroSse] Invalid maxReconnectAttempts (${maxReconnectAttempts}). Defaulting to -1 (infinite).`
      );
      maxReconnectAttempts = -1;
    }
  }

  let maxAuthRetries = config.maxAuthRetries;
  if (maxAuthRetries !== undefined) {
    if (!Number.isFinite(maxAuthRetries) || maxAuthRetries < 0) {
      devWarn(
        `[NitroSse] Invalid maxAuthRetries (${maxAuthRetries}). Defaulting to 3.`
      );
      maxAuthRetries = 3;
    }
  }

  if (config.mock !== undefined) {
    if (!config.mock || typeof config.mock !== 'object') {
      throw new NitroSseValidationError(
        '[NitroSse] Invalid mock config: Expected an object.',
        'INVALID_CONFIG',
        { received: config.mock }
      );
    }
    const mode: unknown = config.mock.mode;
    if (mode !== 'replace' && mode !== 'inject') {
      throw new NitroSseValidationError(
        `[NitroSse] Invalid mock config: 'mode' must be 'replace' or 'inject', received '${String(
          mode
        )}'.`,
        'INVALID_CONFIG',
        { received: mode }
      );
    }
    if (!Array.isArray(config.mock.data)) {
      throw new NitroSseValidationError(
        "[NitroSse] Invalid mock config: 'data' must be an array of mock events.",
        'INVALID_CONFIG',
        { received: typeof config.mock.data }
      );
    }
  }

  return {
    ...config,
    url: trimmedUrl,
    ...(lowerMethod !== undefined ? { method: lowerMethod } : {}),
    ...(connectionTimeoutMs !== undefined ? { connectionTimeoutMs } : {}),
    ...(readTimeoutMs !== undefined ? { readTimeoutMs } : {}),
    ...(batchingIntervalMs !== undefined ? { batchingIntervalMs } : {}),
    ...(maxBufferSize !== undefined ? { maxBufferSize } : {}),
    ...(retryIntervalMs !== undefined ? { retryIntervalMs } : {}),
    ...(maxRetryIntervalMs !== undefined ? { maxRetryIntervalMs } : {}),
    ...(jitterFactor !== undefined ? { jitterFactor } : {}),
    ...(maxReconnectAttempts !== undefined ? { maxReconnectAttempts } : {}),
    ...(maxAuthRetries !== undefined ? { maxAuthRetries } : {}),
  };
}

/**
 * Public facade and typed event emitter for NitroSse, delegating streaming execution to an SseDriver strategy.
 */
export class NitroSseClient implements SseClient {
  private _native: NitroSse | null;
  private _baseDriver: SseDriver;
  private _driver: SseDriver;
  private _listeners: Map<string, Set<SseListener>> = new Map();
  private _legacyCallback?: (events: SseEvent[]) => void;
  private _config?: SseConfig;
  private _isDisposed = false;
  private _pendingHeaders: Record<string, string> = {};
  private _pendingLastEventId?: string;
  private _unhandledErrorReporter = new UnhandledSseErrorReporter();
  private _warnedInsecureInterceptorUrl: string | null = null;
  private _isConfiguring = false;

  constructor(nativeOrDriver: NitroSse | SseDriver) {
    if (
      typeof nativeOrDriver === 'object' &&
      nativeOrDriver !== null &&
      'injectMockEvent' in nativeOrDriver
    ) {
      this._native = null;
      this._baseDriver = nativeOrDriver as SseDriver;
      if (typeof (this._baseDriver as any).setDispatchEvents === 'function') {
        (this._baseDriver as any).setDispatchEvents((events: SseEvent[]) =>
          this._dispatchEvents(events)
        );
      }
    } else {
      this._native = nativeOrDriver as NitroSse;
      this._baseDriver = new NativeDriver(this._native, (events) =>
        this._dispatchEvents(events)
      );
    }
    this._driver = this._baseDriver;
  }

  static fromDriver(driver: SseDriver): NitroSseClient {
    return new NitroSseClient(driver);
  }

  get isDisposed(): boolean {
    return this._isDisposed;
  }

  private _checkDisposed(): void {
    if (this._isDisposed) {
      throw new NitroSseDisposedError();
    }
  }

  setup(
    config: SseClientOptions,
    onEvent?: (events: SseEvent[]) => void
  ): void {
    this._checkDisposed();

    if (onEvent !== undefined && typeof onEvent !== 'function') {
      throw new NitroSseValidationError(
        "[NitroSse] setup: 'onEvent' must be a function.",
        'INVALID_ARGUMENT',
        { received: typeof onEvent }
      );
    }

    const validatedConfig = validateConfig(config);
    this._unhandledErrorReporter.reset();
    this._warnedInsecureInterceptorUrl = null;

    if (this.isConnected()) {
      devWarn(
        '[NitroSse] setup() called while connection is active; stopping previous stream before reconfiguring.'
      );
      this._isConfiguring = true;
      try {
        this._driver.stop();
      } finally {
        this._isConfiguring = false;
      }
    }

    const hasHeaders =
      Object.keys(this._pendingHeaders).length > 0 ||
      validatedConfig.headers !== undefined;
    const cleanHeaders = hasHeaders
      ? sanitizeHeaders({
          ...this._pendingHeaders,
          ...validatedConfig.headers,
        })
      : undefined;

    const rawOnBeforeRequest = validatedConfig.onBeforeRequest;
    const safeOnBeforeRequest = rawOnBeforeRequest
      ? async () => {
          try {
            const h = await rawOnBeforeRequest();
            if (h && typeof h === 'object' && !Array.isArray(h)) {
              if (this._warnedInsecureInterceptorUrl !== validatedConfig.url) {
                const warned = warnInsecureCredentials(
                  validatedConfig.url,
                  h as Record<string, unknown>
                );
                if (warned) {
                  this._warnedInsecureInterceptorUrl = validatedConfig.url;
                }
              }
              return sanitizeHeaders(h);
            }
            if (h !== undefined && h !== null) {
              devWarn(
                '[NitroSse] onBeforeRequest returned an invalid headers value (expected an object):',
                h
              );
            }
            return {};
          } catch (err) {
            logError('[NitroSse] Error in onBeforeRequest interceptor:', err);
            throw err;
          }
        }
      : undefined;

    const pureConfig: SseConfig = { ...validatedConfig };
    delete (pureConfig as unknown as Record<string, unknown>).onBeforeRequest;
    this._config = {
      ...pureConfig,
      ...(cleanHeaders !== undefined ? { headers: cleanHeaders } : {}),
    };
    this._pendingHeaders = {};
    this._legacyCallback = onEvent;

    const isDev = isDevEnvironment();
    const mockConfig = isDev ? this._config.mock : undefined;
    if (!isDev) {
      delete this._config.mock;
    }

    if (mockConfig) {
      devWarn(
        '\n' +
          '=================================================================\n' +
          '⚠️  [react-native-nitro-sse] WARNING: MOCK STREAMING IS ENABLED! ⚠️\n' +
          `   Mode: ${mockConfig.mode.toUpperCase()} | Speed: ${
            mockConfig.eventsPerSecond ?? 1
          } events/sec\n` +
          '   Please ensure mocking is disabled before building for production!\n' +
          '=================================================================\n'
      );
      const mockEngine = new MockSseEngine(mockConfig, (events) => {
        this._dispatchEvents(events);
      });

      this._driver =
        mockConfig.mode === 'replace'
          ? new MockReplaceDriver(mockEngine)
          : new MockInjectDriver(this._baseDriver, mockEngine);
    } else {
      this._driver = this._baseDriver;
    }

    // Delegate setup to the driver
    this._driver.setup(this._config, safeOnBeforeRequest);

    // Drivers reset Last-Event-ID on setup(); re-apply an id set before setup().
    if (this._pendingLastEventId !== undefined) {
      const pendingId = this._pendingLastEventId;
      this._pendingLastEventId = undefined;
      this._driver.setLastProcessedId(pendingId);
    }
  }

  addEventListener<TData = AnyMap>(
    type: string,
    listener: SseListener<TData>
  ): void {
    this._checkDisposed();
    if (typeof type !== 'string' || !type.trim()) {
      throw new NitroSseValidationError(
        "[NitroSse] addEventListener: 'type' must be a non-empty string.",
        'INVALID_ARGUMENT',
        { received: type }
      );
    }
    if (typeof listener !== 'function') {
      throw new NitroSseValidationError(
        "[NitroSse] addEventListener: 'listener' must be a function.",
        'INVALID_ARGUMENT',
        { received: typeof listener }
      );
    }
    const cleanType = type.trim();
    if (cleanType === 'error') {
      this._unhandledErrorReporter.reset();
    }
    if (!this._listeners.has(cleanType)) {
      this._listeners.set(cleanType, new Set());
    }
    this._listeners.get(cleanType)!.add(listener as SseListener);
  }

  removeEventListener<TData = AnyMap>(
    type: string,
    listener: SseListener<TData>
  ): void {
    this._checkDisposed();
    if (typeof type !== 'string' || typeof listener !== 'function') {
      return;
    }
    this._listeners.get(type.trim())?.delete(listener as SseListener);
  }

  removeAllEventListeners(type?: string): void {
    this._checkDisposed();
    if (type !== undefined) {
      if (typeof type === 'string' && type.trim()) {
        this._listeners.delete(type.trim());
      }
    } else {
      this._listeners.clear();
    }
  }

  private _emit(type: string, event: SseEvent): void {
    const listeners = this._listeners.get(type);
    if (!listeners || listeners.size === 0) return;

    // Snapshot count to skip listeners added mid-iteration
    const snapshot = listeners.size;
    let i = 0;
    for (const listener of listeners) {
      if (i++ >= snapshot) break;
      try {
        listener(event);
      } catch (e) {
        logError(`[NitroSse] Error in event listener for "${type}":`, e);
      }
    }
  }

  private _dispatchEvents(events: SseEvent[]): void {
    if (this._isDisposed || !Array.isArray(events)) return;
    try {
      this._legacyCallback?.(events);
    } catch (e) {
      logError('[NitroSse] Error in legacy onEvent callback:', e);
    }
    for (const event of events) {
      if (!event || typeof event !== 'object') continue;
      if (event.type === 'open') {
        this._unhandledErrorReporter.reset();
      } else if (event.type === 'error') {
        const hasErrorHandler =
          Boolean(this._legacyCallback) ||
          (this._listeners.get('error')?.size ?? 0) > 0;
        if (!hasErrorHandler) {
          this._unhandledErrorReporter.report('[NitroSse]', event);
        }
      }
      // NOTE: Deviates from WHATWG EventSource. A named event (`event: <name>`) is emitted to BOTH
      // 'message' and '<name>' listeners; the spec dispatches it to '<name>' only. Server event names
      // also share the namespace with lifecycle events ('open', 'error', 'close', 'heartbeat', 'state'),
      // so e.g. `event: error` reaches 'error' listeners with `type: 'message'`.
      // TODO(breaking-change): Dispatch named events to their own listeners only and isolate lifecycle
      // names. Must ship together with the matching change in useNitroSse (onMessage + events).
      if (event.type) {
        this._emit(event.type, event);
      }
      if (event.event && event.event !== event.type) {
        this._emit(event.event, event);
      }
      if (event.type === 'state' && event.state === 'closed') {
        this._emit('close', {
          type: 'close',
          statusCode: event.statusCode ?? 200,
          state: 'closed',
        });
      }
    }
  }

  start(): void {
    this._checkDisposed();
    if (this._isConfiguring) {
      devWarn(
        '[NitroSse] Ignoring start() called synchronously during setup() teardown.'
      );
      return;
    }
    if (!this._config) {
      throw new NitroSseStateError(
        '[NitroSse] Cannot start SSE stream: client is not configured. Call setup(config) first.'
      );
    }
    this._driver.start();
  }

  stop(): void {
    this._checkDisposed();
    this._driver.stop();
  }

  restart(): void {
    this._checkDisposed();
    if (this._isConfiguring) {
      devWarn(
        '[NitroSse] Ignoring restart() called synchronously during setup() teardown.'
      );
      return;
    }
    if (!this._config) {
      throw new NitroSseStateError(
        '[NitroSse] Cannot restart SSE stream: client is not configured. Call setup(config) first.'
      );
    }
    this._driver.restart();
  }

  flush(): void {
    this._checkDisposed();
    this._driver.flush();
  }

  isConnected(): boolean {
    if (this._isDisposed) return false;
    return this._driver.isConnected();
  }

  getStats(): SseStats {
    if (this._isDisposed) {
      return {
        rawBytesReceived: 0,
        decompressedBytesReceived: undefined,
        totalBytesReceived: 0,
        chunksReceived: 0,
        lastStatusCode: undefined,
        totalEventsReceived: 0,
        commentsReceived: 0,
        linesParsed: 0,
        parseErrors: 0,
        serverRetryDelayMs: undefined,
        connectedAt: undefined,
        timeToFirstByteMs: undefined,
        lastEventTime: undefined,
        lastHeartbeatTime: undefined,
        maxEventGapMs: 0,
        eventsBuffered: 0,
        peakBufferedEvents: 0,
        bufferFlushCount: 0,
        bufferOverflowCount: 0,
        connectionAttempts: 0,
        reconnectCount: 0,
        lastReconnectDelayMs: undefined,
        disconnectReason: 'user_stop',
        lastErrorTime: undefined,
        lastErrorCode: undefined,
      };
    }
    return this._driver.getStats();
  }

  getState(): SseState {
    if (this._isDisposed) return 'closed';
    return this._driver.getState();
  }

  updateHeaders(headers: Record<string, string>): void {
    this._checkDisposed();
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
      throw new NitroSseValidationError(
        "[NitroSse] updateHeaders: 'headers' must be an object of key-value pairs.",
        'INVALID_ARGUMENT',
        { received: headers }
      );
    }
    const clean = sanitizeHeaders(headers);
    if (!this._config) {
      this._pendingHeaders = { ...this._pendingHeaders, ...clean };
      this._driver.updateHeaders(clean);
    } else {
      warnInsecureCredentials(this._config.url, clean);
      this._config.headers = { ...this._config.headers, ...clean };
      this._driver.updateHeaders(this._config.headers);
    }
  }

  setLastProcessedId(id: string): void {
    this._checkDisposed();
    if (typeof id !== 'string') {
      throw new NitroSseValidationError(
        "[NitroSse] setLastProcessedId: 'id' must be a string.",
        'INVALID_ARGUMENT',
        { received: id }
      );
    }
    if (!this._config) {
      this._pendingLastEventId = id;
    }
    this._driver.setLastProcessedId(id);
  }

  injectMockEvent(event: Partial<SseEvent>): void {
    this._checkDisposed();
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      throw new NitroSseValidationError(
        "[NitroSse] injectMockEvent: 'event' must be an object.",
        'INVALID_ARGUMENT',
        { received: event }
      );
    }
    this._driver.injectMockEvent(event);
  }

  dispose(): void {
    if (this._isDisposed) return;
    this._isDisposed = true;
    this._listeners.clear();
    this._legacyCallback = undefined;
    this._pendingHeaders = {};
    this._pendingLastEventId = undefined;
    this._unhandledErrorReporter.reset();
    this._warnedInsecureInterceptorUrl = null;
    this._driver.dispose();
  }
}
