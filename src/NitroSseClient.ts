import type {
  SseClient,
  SseClientOptions,
  SseConfig,
  SseEvent,
  SseMessageEvent,
  SseStats,
  SseState,
} from './SseInterface';
import type { SseDriver } from './SseDriver';
import {
  NitroSseValidationError,
  NitroSseDisposedError,
} from './NitroSseError';
import {
  devWarn,
  isDevEnvironment,
  logError,
  UnhandledSseErrorReporter,
  WarnOncePerName,
} from './SseConsoleLogger';
import {
  isDefaultEventName,
  LIFECYCLE_NAMES,
  toListenerName,
} from './SseEventNames';

/** Stored form of every listener; the public overloads tie each name to the event it receives. */
type AnyListener = (event: SseEvent) => void;

/**
 * Sanitizes HTTP headers by stripping carriage returns, newlines, null bytes,
 * converting non-string values to strings, and pruning null/undefined values.
 * Names are case-insensitive: of two that differ only in case, the later one is kept.
 */
export function sanitizeHeaders(
  headers?: Record<string, unknown>
): Record<string, string> {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    return {};
  }
  const clean: Record<string, string> = {};
  const keptNames = new Map<string, string>();
  for (const [key, rawValue] of Object.entries(headers)) {
    if (rawValue === null || rawValue === undefined) continue;
    const cleanKey = String(key)
      .replace(/[\r\n\0]+/g, '')
      .trim();
    if (!cleanKey) continue;
    const cleanVal = String(rawValue).replace(/[\r\n\0]+/g, '');
    const lowerKey = cleanKey.toLowerCase();
    const earlierKey = keptNames.get(lowerKey);
    if (earlierKey !== undefined) delete clean[earlierKey];
    keptNames.set(lowerKey, cleanKey);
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
function warnInsecureCredentials(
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

  if (config.onBatch !== undefined && typeof config.onBatch !== 'function') {
    throw new NitroSseValidationError(
      "[NitroSse] Invalid config: 'onBatch' must be a function.",
      'INVALID_CONFIG',
      { received: typeof config.onBatch }
    );
  }

  if (
    config.namedEventDispatch !== undefined &&
    config.namedEventDispatch !== 'legacy' &&
    config.namedEventDispatch !== 'whatwg'
  ) {
    throw new NitroSseValidationError(
      "[NitroSse] Invalid config: 'namedEventDispatch' must be 'legacy' or 'whatwg'.",
      'INVALID_CONFIG',
      { received: config.namedEventDispatch }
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

  let minStableConnectionMs = config.minStableConnectionMs;
  if (minStableConnectionMs !== undefined) {
    if (!Number.isFinite(minStableConnectionMs) || minStableConnectionMs < 0) {
      devWarn(
        `[NitroSse] Invalid minStableConnectionMs (${minStableConnectionMs}). Resetting to default 10000.`
      );
      minStableConnectionMs = 10000;
    }
  }

  if ((config as unknown as Record<string, unknown>).mock !== undefined) {
    throw new NitroSseValidationError(
      `[NitroSse] Invalid config: 'mock' was removed in v4. Point 'url' at a local SSE server instead (see README "Local test server").`,
      'INVALID_CONFIG'
    );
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
    ...(minStableConnectionMs !== undefined ? { minStableConnectionMs } : {}),
  };
}

/**
 * Strips the JS-only options before the config crosses to a driver. The single place that knows
 * which `SseClientOptions` keys never reach native or `FetchSseDriver`.
 */
function toDriverConfig(options: SseClientOptions): SseConfig {
  const config: SseClientOptions = { ...options };
  delete config.onBeforeRequest;
  delete config.onBatch;
  delete config.autoParseJSON;
  delete config.namedEventDispatch;
  return config;
}

/**
 * Public facade and typed event emitter for NitroSse, delegating streaming execution to an SseDriver strategy.
 */
export class NitroSseClient implements SseClient {
  private _driver: SseDriver;
  private _listeners: Map<string, Set<AnyListener>> = new Map();
  private _onBatch?: (events: SseEvent[]) => void;
  private _autoParseJSON: boolean;
  private _legacyNamedDispatch: boolean;
  private _messageTap?: (event: SseMessageEvent) => void;
  private _droppedEventWarner = new WarnOncePerName();
  private _config: SseConfig;
  private _isDisposed = false;
  private _heartbeatEventsEnabled = false;
  private _unhandledErrorReporter = new UnhandledSseErrorReporter();
  private _warnedInsecureInterceptorUrl: string | null = null;

  /**
   * Validates `options`, then configures `driver` once. Does not start the stream.
   * @throws {NitroSseValidationError} If `options` are invalid; thrown before any call to `driver`.
   */
  constructor(driver: SseDriver, options: SseClientOptions) {
    const validatedConfig = validateConfig(options);
    this._driver = driver;
    this._driver.setDispatchEvents((events) => this._dispatchEvents(events));

    const cleanHeaders =
      validatedConfig.headers !== undefined
        ? sanitizeHeaders(validatedConfig.headers)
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

    this._config = {
      ...toDriverConfig(validatedConfig),
      ...(cleanHeaders !== undefined ? { headers: cleanHeaders } : {}),
    };
    this._onBatch = validatedConfig.onBatch;
    this._autoParseJSON = validatedConfig.autoParseJSON === true;
    this._legacyNamedDispatch = validatedConfig.namedEventDispatch === 'legacy';

    this._driver.setup(this._config, safeOnBeforeRequest);
  }

  get isDisposed(): boolean {
    return this._isDisposed;
  }

  private _checkDisposed(): void {
    if (this._isDisposed) {
      throw new NitroSseDisposedError();
    }
  }

  // The typed overloads are declared once, on SseClient.
  addEventListener(type: string, listener: (event: never) => void): void {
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
    this._listeners.get(cleanType)!.add(listener as AnyListener);
    this._syncHeartbeatForwarding();
  }

  // The typed overloads are declared once, on SseClient.
  removeEventListener(type: string, listener: (event: never) => void): void {
    this._checkDisposed();
    if (typeof type !== 'string' || typeof listener !== 'function') {
      return;
    }
    this._listeners.get(type.trim())?.delete(listener as AnyListener);
    this._syncHeartbeatForwarding();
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
    this._syncHeartbeatForwarding();
  }

  /** Heartbeats cross from the driver only while a `heartbeat` listener is registered. */
  private _syncHeartbeatForwarding(): void {
    const wanted = (this._listeners.get('heartbeat')?.size ?? 0) > 0;
    if (wanted === this._heartbeatEventsEnabled) return;
    this._heartbeatEventsEnabled = wanted;
    this._driver.setHeartbeatEventsEnabled(wanted);
  }

  private _emit(type: string, event: SseEvent): void {
    if (this._isDisposed) return;
    const listeners = this._listeners.get(type);
    if (!listeners || listeners.size === 0) return;

    // Snapshot count to skip listeners added mid-iteration
    const snapshot = listeners.size;
    let i = 0;
    for (const listener of listeners) {
      if (this._isDisposed || i++ >= snapshot) break;
      try {
        listener(event);
      } catch (e) {
        logError(`[NitroSse] Error in event listener for "${type}":`, e);
      }
    }
  }

  /** The single JSON parse point: runs before `onBatch` and listeners see the batch. */
  private _parseMessageData(events: SseEvent[]): void {
    for (const event of events) {
      if (event?.type !== 'message' || typeof event.data !== 'string') continue;
      try {
        event.parsedData = JSON.parse(event.data);
      } catch {
        // Leave parsedData unset when data is not valid JSON
      }
    }
  }

  /** @internal Hook-only. Receives every `type: 'message'` event before public dispatch. */
  _setMessageTap(tap: ((event: SseMessageEvent) => void) | undefined): void {
    this._messageTap = tap;
  }

  /** @internal Hook-only. Whether `addEventListener(type, ...)` has registered a listener. */
  _hasListener(type: string): boolean {
    return (this._listeners.get(type)?.size ?? 0) > 0;
  }

  /** True when a server event delivered to `type` listeners would reach nobody, not even `onBatch` or the hook. */
  private _isUnreceived(type: string): boolean {
    return (
      !this._isDisposed &&
      !this._messageTap &&
      !this._onBatch && // onBatch already received the event, so it was not dropped
      !this._hasListener(type)
    );
  }

  /** WHATWG dispatch: a named event reaches only its own listeners; lifecycle names stay reserved. */
  private _dispatchMessage(event: SseMessageEvent): void {
    try {
      this._messageTap?.(event);
    } catch (e) {
      logError('[NitroSse] Error in message tap:', e);
    }
    if (this._isDisposed) return;
    const name = toListenerName(event.event);
    if (isDefaultEventName(name)) {
      this._emit('message', event);
      return;
    }
    if (LIFECYCLE_NAMES.has(name)) {
      if (this._isUnreceived('message')) {
        this._droppedEventWarner.warn(
          name,
          `[NitroSse] Event "${name}" has no 'message' listener and was dropped. The name is reserved for lifecycle events, so since v4 a server event using it is delivered to 'message' listeners only: add addEventListener('message', ...).`
        );
      }
      this._emit('message', event);
      return;
    }
    if (this._legacyNamedDispatch) {
      this._emit('message', event);
    } else if (this._isUnreceived(name)) {
      this._droppedEventWarner.warn(
        name,
        `[NitroSse] Event "${name}" has no listener and was dropped. Since v4 named events are no longer delivered to 'message' listeners: add addEventListener('${name}', ...) or set namedEventDispatch: 'legacy'.`
      );
    }
    this._emit(name, event);
  }

  private _dispatchEvents(events: SseEvent[]): void {
    if (this._isDisposed || !Array.isArray(events)) return;
    if (this._autoParseJSON) {
      this._parseMessageData(events);
    }
    try {
      this._onBatch?.(events);
    } catch (e) {
      logError('[NitroSse] Error in onBatch callback:', e);
    }
    if (this._isDisposed) return;
    for (const event of events) {
      if (this._isDisposed) break;
      if (!event || typeof event !== 'object') continue;
      if (event.type === 'open') {
        this._unhandledErrorReporter.reset();
      } else if (event.type === 'error') {
        const hasErrorHandler =
          Boolean(this._onBatch) ||
          (this._listeners.get('error')?.size ?? 0) > 0;
        if (!hasErrorHandler) {
          this._unhandledErrorReporter.report('[NitroSse]', event);
        }
      }
      if (event.type === 'message') {
        this._dispatchMessage(event);
      } else if (event.type) {
        this._emit(event.type, event);
      }
      if (
        !this._isDisposed &&
        event.type === 'state' &&
        event.state === 'closed'
      ) {
        this._emit('close', { type: 'close' });
      }
    }
  }

  start(): void {
    this._checkDisposed();
    this._driver.start();
  }

  stop(): void {
    this._checkDisposed();
    this._driver.stop();
  }

  restart(): void {
    this._checkDisposed();
    this._driver.restart();
  }

  flush(): void {
    this._checkDisposed();
    this._driver.flush();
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

  setHeaders(headers: Record<string, string>): void {
    this._checkDisposed();
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
      throw new NitroSseValidationError(
        "[NitroSse] setHeaders: 'headers' must be an object of key-value pairs.",
        'INVALID_ARGUMENT',
        { received: headers }
      );
    }
    const clean = sanitizeHeaders(headers);
    warnInsecureCredentials(this._config.url, clean);
    this._config.headers = clean;
    this._driver.setHeaders(clean);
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
    this._driver.setLastProcessedId(id);
  }

  dispose(): void {
    if (this._isDisposed) return;
    this._isDisposed = true;
    this._listeners.clear();
    this._onBatch = undefined;
    this._messageTap = undefined;
    this._droppedEventWarner.reset();
    this._unhandledErrorReporter.reset();
    this._warnedInsecureInterceptorUrl = null;
    this._driver.dispose();
  }
}
