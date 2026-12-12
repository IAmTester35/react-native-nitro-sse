import { useEffect, useRef, useState, useCallback } from 'react';
import { createNitroSse } from './createNitroSse';
import type {
  SseClient,
  SseClientOptions,
  SseEvent,
  SseState,
  SseStats,
} from './SseInterface';
import type { AnyMap } from 'react-native-nitro-modules';
import {
  devWarn,
  isDevEnvironment,
  logError,
  UnhandledSseErrorReporter,
} from './SseConsoleLogger';

type SseEventMap = object;

export interface UseNitroSseOptions<
  TEvents extends SseEventMap = Record<string, AnyMap>,
  TMessage = AnyMap
> extends SseClientOptions {
  /**
   * Whether to automatically start streaming on mount or when URL changes.
   * @default true
   */
  autoStart?: boolean;
  /** Map of handlers for specific custom event types */
  events?: {
    [K in keyof TEvents]?: (event: SseEvent<TEvents[K]>) => void;
  };
  /** Handler for incoming message events (both default and custom events) */
  onMessage?: (event: SseEvent<TMessage>) => void;
  /** Handler for transport or connection errors */
  onError?: (event: SseEvent) => void;
  /** Handler for stream open events */
  onOpen?: (event: SseEvent) => void;
  /** Handler for stream close events */
  onClose?: (event: SseEvent) => void;
  /** Handler for keep-alive heartbeat ping events */
  onHeartbeat?: (event: SseEvent) => void;
  /** Handler for connection state transitions */
  onStateChange?: (state: SseState) => void;
}

export interface UseNitroSseReturn {
  /** Underlying SseClient instance (null if uninitialized or failed) */
  client: SseClient | null;
  /** Whether the client instance has finished mounting and is ready */
  isReady: boolean;
  /** Current connection state */
  state: SseState;
  /** Whether the client connection is currently running */
  isConnected: boolean;
  /** Start the stream manually */
  start: () => void;
  /** Stop the stream manually */
  stop: () => void;
  /**
   * Reconnect with a fresh handshake. Resets the auth retry counter; usable to recover from `failed`.
   */
  restart: () => void;
  /** Force flush buffered events to JS */
  flush: () => void;
  /** Update request headers */
  updateHeaders: (headers: Record<string, string>) => void;
  /**
   * Set the `Last-Event-ID` sent on subsequent reconnects. Only applies once `isReady` is true
   * (before that it only logs a warning). The id is lost when the client is re-created (config change
   * or removed header key); to resume on mount, pass `headers: { 'Last-Event-ID': savedId }`.
   */
  setLastProcessedId: (id: string) => void;
  /** Get connection statistics */
  getStats: () => SseStats | undefined;
  /** Manually inject a mock event into the stream (for testing/debugging) */
  injectMockEvent: (event: Partial<SseEvent>) => void;
}

/**
 * Safely serializes an object into a stable JSON string:
 * - Sorts object keys to avoid reconnection on equivalent configs with reordered keys.
 * - Handles circular structures by substituting '[Circular]'.
 * - Handles BigInt by converting to string.
 * - Catches any unexpected serialization error and falls back gracefully.
 */
export function safeSerializeConfig(obj: unknown): string {
  if (obj === null || typeof obj !== 'object') {
    return String(obj);
  }
  const seen = new WeakSet();
  try {
    return JSON.stringify(obj, (_key, value) => {
      if (typeof value === 'bigint') {
        return value.toString();
      }
      if (typeof value === 'object' && value !== null) {
        if (seen.has(value)) {
          return '[Circular]';
        }
        seen.add(value);
        if (!Array.isArray(value)) {
          const sorted: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(value).sort(([a], [b]) =>
            a.localeCompare(b)
          )) {
            sorted[k] = v;
          }
          return sorted;
        }
      }
      return value;
    });
  } catch (e) {
    devWarn(
      '[useNitroSse] Failed to serialize config object, falling back to string representation:',
      e
    );
    return String(obj);
  }
}

/**
 * Derives the `isConnected` flag from the connection state without a native JSI call.
 * Matches the semantics of `SseClient.isConnected()`: true for 'connecting', 'open', or 'reconnecting'.
 */
function isConnectedState(s: SseState): boolean {
  return s === 'connecting' || s === 'open' || s === 'reconnecting';
}

/**
 * Automatically handles client instantiation, listener attachment, state tracking, and lifecycle disposal on unmount.
 *
 * @param options SSE configuration options, callbacks, and custom event handlers.
 * @returns State, client instance, and imperative control methods.
 */
export function useNitroSse<
  TEvents extends SseEventMap = Record<string, AnyMap>,
  TMessage = AnyMap
>(options: UseNitroSseOptions<TEvents, TMessage>): UseNitroSseReturn {
  const isValidOptions =
    Boolean(options) && typeof options === 'object' && !Array.isArray(options);
  const safeOptions: Partial<UseNitroSseOptions<TEvents, TMessage>> =
    isValidOptions ? options : {};

  if (!isValidOptions && isDevEnvironment()) {
    logError(
      '[useNitroSse] Invalid options provided. Expected an options object.'
    );
  }

  const {
    autoStart = true,
    headers,
    onMessage,
    onError,
    onOpen,
    onClose,
    onHeartbeat,
    onStateChange,
    events,
    onBeforeRequest,
    ...restConfig
  } = safeOptions;

  // Underlying client reference for imperative callbacks
  const clientRef = useRef<SseClient | null>(null);
  const [client, setClient] = useState<SseClient | null>(null);

  const [state, setState] = useState<SseState>('idle');
  const isConnected = isConnectedState(state);

  // Validate URL presence for connection guard
  const validUrl =
    typeof restConfig.url === 'string' && restConfig.url.trim().length > 0
      ? restConfig.url
      : null;
  const hasValidUrl = validUrl !== null;

  // Keep references to latest options and guard without causing teardown
  const headersRef = useRef(headers);
  const restConfigRef = useRef(restConfig);
  const hasValidUrlRef = useRef(hasValidUrl);

  // Callback ref holding the latest handler references across renders
  const callbacksRef = useRef<
    Pick<
      UseNitroSseOptions<TEvents, TMessage>,
      | 'onMessage'
      | 'onError'
      | 'onOpen'
      | 'onClose'
      | 'onHeartbeat'
      | 'onStateChange'
      | 'events'
      | 'onBeforeRequest'
    >
  >({
    onMessage,
    onError,
    onOpen,
    onClose,
    onHeartbeat,
    onStateChange,
    events,
    onBeforeRequest,
  });

  const lastSyncedHeadersKeyRef = useRef<string | null>(null);
  const validUrlRef = useRef<string | null>(validUrl);

  // Track committed header key removals during render (React's derived state from prev render pattern)
  // so lifecycle cleanup disposes the old client BEFORE any child passive useEffect can call restart().
  const currentHeaderKeys =
    headers && typeof headers === 'object' ? Object.keys(headers).sort() : [];
  const [headerTracking, setHeaderTracking] = useState<{
    keys: string[];
    removalEpoch: number;
  }>(() => ({ keys: currentHeaderKeys, removalEpoch: 0 }));

  const currentKeysSet = new Set(currentHeaderKeys);
  const hasRemovedHeaderKey = headerTracking.keys.some(
    (k) => !currentKeysSet.has(k)
  );
  const headerRemovalEpoch = hasRemovedHeaderKey
    ? headerTracking.removalEpoch + 1
    : headerTracking.removalEpoch;
  if (
    hasRemovedHeaderKey ||
    currentHeaderKeys.length !== headerTracking.keys.length ||
    currentHeaderKeys.some((k, i) => k !== headerTracking.keys[i])
  ) {
    setHeaderTracking({
      keys: currentHeaderKeys,
      removalEpoch: headerRemovalEpoch,
    });
  }

  // Synchronize options, guard, and callback references after render commit without render-phase mutation
  useEffect(() => {
    headersRef.current = headers;
    restConfigRef.current = restConfig;
    hasValidUrlRef.current = hasValidUrl;
    validUrlRef.current = validUrl;
    callbacksRef.current = {
      onMessage,
      onError,
      onOpen,
      onClose,
      onHeartbeat,
      onStateChange,
      events,
      onBeforeRequest,
    };
  }, [
    headers,
    restConfig,
    hasValidUrl,
    validUrl,
    onMessage,
    onError,
    onOpen,
    onClose,
    onHeartbeat,
    onStateChange,
    events,
    onBeforeRequest,
  ]);

  const hasBeforeRequest = Boolean(onBeforeRequest);
  const isHeadersUndefined = headers === undefined;
  const configKey = safeSerializeConfig(restConfig);
  const headersKey = safeSerializeConfig(headers);

  const initializeClient = useCallback(
    (url: string): SseClient | null => {
      let clientInstance: SseClient | null = null;
      const unhandledErrorReporter = new UnhandledSseErrorReporter();
      try {
        clientInstance = createNitroSse();
        clientRef.current = clientInstance;
        setClient(clientInstance);

        const config: SseClientOptions = {
          ...restConfigRef.current,
          url,
          ...(headersRef.current !== undefined
            ? { headers: headersRef.current }
            : {}),
          onBeforeRequest: callbacksRef.current.onBeforeRequest
            ? async () => {
                return callbacksRef.current.onBeforeRequest!();
              }
            : undefined,
        };

        clientInstance.setup(config);

        clientInstance.addEventListener<TMessage>('message', (e) => {
          // NOTE: onMessage receives every message event, including named ones that are also routed to
          // events[name] below — mirrors NitroSseClient's dual dispatch (deviates from WHATWG EventSource).
          // TODO(breaking-change): Route named events to events[name] only, together with NitroSseClient.
          try {
            callbacksRef.current.onMessage?.(e);
          } catch (err) {
            logError(
              '[useNitroSse] Unhandled error in onMessage callback:',
              err
            );
          }
          if (e.event && e.event !== e.type) {
            try {
              const customEvents = callbacksRef.current.events;
              if (
                customEvents &&
                typeof customEvents === 'object' &&
                Object.prototype.hasOwnProperty.call(customEvents, e.event)
              ) {
                const handler = customEvents[e.event as keyof TEvents];
                if (typeof handler === 'function') {
                  (handler as (event: SseEvent<unknown>) => void)(e);
                }
              }
            } catch (err) {
              logError(
                `[useNitroSse] Unhandled error in events['${e.event}'] callback:`,
                err
              );
            }
          }
        });

        clientInstance.addEventListener('error', (e) => {
          if (callbacksRef.current.onError) {
            unhandledErrorReporter.reset();
            callbacksRef.current.onError(e);
          } else if (e.type === 'error') {
            unhandledErrorReporter.report('[useNitroSse]', e);
          }
        });

        clientInstance.addEventListener('open', (e) => {
          unhandledErrorReporter.reset();
          callbacksRef.current.onOpen?.(e);
        });

        clientInstance.addEventListener('close', (e) => {
          callbacksRef.current.onClose?.(e);
        });

        clientInstance.addEventListener('heartbeat', (e) => {
          callbacksRef.current.onHeartbeat?.(e);
        });

        clientInstance.addEventListener('state', (e) => {
          // A server `event: state` shares this listener name (see NitroSseClient._dispatchEvents) but carries no
          // connection state; it is still delivered via onMessage / events.state.
          if (e.type !== 'state') return;
          const newState = e.state ?? 'idle';
          setState(newState);
          callbacksRef.current.onStateChange?.(newState);
        });

        if (autoStart) {
          clientInstance.start();
        }
        const initialState = clientInstance.getState();
        setState(initialState);
        return clientInstance;
      } catch (e) {
        const errorMsg = e instanceof Error ? e.message : String(e);
        logError('[useNitroSse] Failed to initialize NitroSse client:', e);
        clientInstance?.dispose();
        clientRef.current = null;
        setClient(null);
        setState('failed');
        try {
          callbacksRef.current.onError?.({
            type: 'error',
            message: errorMsg,
            statusCode: -1,
          });
        } catch (err) {
          logError(
            '[useNitroSse] Unhandled error in onError during initialization failure:',
            err
          );
        }
        try {
          callbacksRef.current.onStateChange?.('failed');
        } catch (err) {
          logError(
            '[useNitroSse] Unhandled error in onStateChange during initialization failure:',
            err
          );
        }
        return null;
      }
    },
    [autoStart]
  );

  // Instantiates the SseClient, attaches typed event listeners, applies configuration, and disposes on unmount
  // react-doctor-disable-next-line effect-needs-cleanup -- clientRef.current.dispose() completely releases all event listeners and native socket streams
  useEffect(() => {
    lastSyncedHeadersKeyRef.current = headersKey;

    if (validUrl === null) {
      if (autoStart && restConfigRef.current.url !== undefined) {
        devWarn(
          '[useNitroSse] Missing or empty url in options. Connection will not start until a valid URL is provided.'
        );
      }
      setState('idle');
      clientRef.current = null;
      setClient(null);
      return () => {};
    }

    initializeClient(validUrl);

    return () => {
      if (clientRef.current) {
        clientRef.current.dispose();
        clientRef.current = null;
        setClient(null);
      }
    };
    // Recreate client if headers becomes undefined or keys are removed to purge stale native headers
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    configKey,
    autoStart,
    hasBeforeRequest,
    hasValidUrl,
    isHeadersUndefined,
    headerRemovalEpoch,
    initializeClient,
  ]);

  // Synchronize value-only or additive header updates dynamically without reconnecting
  useEffect(() => {
    if (lastSyncedHeadersKeyRef.current === headersKey) {
      return;
    }
    lastSyncedHeadersKeyRef.current = headersKey;

    const currentHeaders = headersRef.current;
    if (clientRef.current && currentHeaders !== undefined) {
      try {
        clientRef.current.updateHeaders(currentHeaders);
      } catch (err) {
        logError('[useNitroSse] Failed to dynamically update headers:', err);
      }
    }
  }, [headersKey]);

  // Imperative control callbacks wrapped in useCallback for stable references
  const start = useCallback(() => {
    if (clientRef.current) {
      try {
        clientRef.current.start();
        const s = clientRef.current.getState();
        setState(s);
      } catch (err) {
        logError('[useNitroSse] Failed to start client:', err);
      }
    } else if (validUrlRef.current === null) {
      devWarn(
        '[useNitroSse] Cannot start SSE stream: url is empty or invalid.'
      );
    } else {
      devWarn(
        '[useNitroSse] start() was called before the client was initialized.'
      );
    }
  }, []);

  const stop = useCallback(() => {
    if (clientRef.current) {
      try {
        clientRef.current.stop();
        const s = clientRef.current.getState();
        setState(s);
      } catch (err) {
        logError('[useNitroSse] Failed to stop client:', err);
      }
    } else {
      devWarn(
        '[useNitroSse] stop() was called before the client was initialized.'
      );
    }
  }, []);

  const restart = useCallback(() => {
    if (clientRef.current) {
      try {
        clientRef.current.restart();
        const s = clientRef.current.getState();
        setState(s);
      } catch (err) {
        logError('[useNitroSse] Failed to restart client:', err);
      }
    } else if (validUrlRef.current === null) {
      devWarn(
        '[useNitroSse] Cannot restart SSE stream: url is empty or invalid.'
      );
    } else {
      devWarn(
        '[useNitroSse] restart() was called before the client was initialized.'
      );
    }
  }, []);

  const flush = useCallback(() => {
    if (clientRef.current) {
      try {
        clientRef.current.flush();
      } catch (err) {
        logError('[useNitroSse] Failed to flush events:', err);
      }
    } else {
      devWarn(
        '[useNitroSse] flush() was called before the client was initialized.'
      );
    }
  }, []);

  const updateHeaders = useCallback((newHeaders: Record<string, string>) => {
    if (clientRef.current) {
      try {
        clientRef.current.updateHeaders(newHeaders);
      } catch (err) {
        logError('[useNitroSse] Failed to update headers:', err);
      }
    } else {
      devWarn(
        '[useNitroSse] updateHeaders() was called before the client was initialized.'
      );
    }
  }, []);

  const setLastProcessedId = useCallback((id: string) => {
    if (clientRef.current) {
      try {
        clientRef.current.setLastProcessedId(id);
      } catch (err) {
        logError('[useNitroSse] Failed to set last processed ID:', err);
      }
    } else {
      devWarn(
        '[useNitroSse] setLastProcessedId() was called before the client was initialized.'
      );
    }
  }, []);

  const getStats = useCallback((): SseStats | undefined => {
    try {
      return clientRef.current?.getStats();
    } catch (err) {
      devWarn('[useNitroSse] Failed to get stats:', err);
      return undefined;
    }
  }, []);

  const injectMockEvent = useCallback((event: Partial<SseEvent>) => {
    if (clientRef.current) {
      try {
        clientRef.current.injectMockEvent(event);
      } catch (err) {
        logError('[useNitroSse] Failed to inject mock event:', err);
      }
    } else {
      devWarn(
        '[useNitroSse] injectMockEvent() was called before the client was initialized.'
      );
    }
  }, []);

  return {
    client: client ?? clientRef.current,
    isReady: Boolean(client ?? clientRef.current),
    state,
    isConnected,
    start,
    stop,
    restart,
    flush,
    updateHeaders,
    setLastProcessedId,
    getStats,
    injectMockEvent,
  };
}
