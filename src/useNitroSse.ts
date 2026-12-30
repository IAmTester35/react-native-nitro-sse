import {
  useEffect,
  useRef,
  useState,
  useCallback,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type {
  SseClient,
  SseClientOptions,
  SseCloseEvent,
  SseErrorEvent,
  SseEventReason,
  SseHeartbeatEvent,
  SseMessageEvent,
  SseOpenEvent,
  SseState,
  SseStateEvent,
  SseStats,
} from './SseInterface';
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
import type { NitroSseClient } from './NitroSseClient';

type SseEventMap = object;

export interface UseNitroSseOptions<
  TEvents extends SseEventMap = Record<string, unknown>,
  TMessage = unknown
> extends SseClientOptions {
  /**
   * Whether to automatically start streaming on mount or when URL changes.
   * @default true
   */
  autoStart?: boolean;
  /**
   * Handlers by server event name (`event: <name>`), including the names 'open', 'error', 'close',
   * 'heartbeat' and 'state'. Unnamed events and `event: message` go to `onMessage` instead.
   */
  events?: {
    [K in keyof TEvents]?: (event: SseMessageEvent<TEvents[K]>) => void;
  };
  /** Handler for unnamed events and `event: message`. */
  onMessage?: (event: SseMessageEvent<TMessage>) => void;
  /** Handler for transport or connection errors */
  onError?: (event: SseErrorEvent) => void;
  /** Handler for stream open events */
  onOpen?: (event: SseOpenEvent) => void;
  /** Handler for stream close events */
  onClose?: (event: SseCloseEvent) => void;
  /**
   * Handler for keep-alive heartbeat ping events (SSE `:` comments). Heartbeats are forwarded to JS,
   * including to `onBatch`, only while this handler is given.
   */
  onHeartbeat?: (event: SseHeartbeatEvent) => void;
  /**
   * Handler for connection state transitions; `reason` is set for `reconnecting` and `failed`.
   * `reconnecting` is repeated for every scheduled retry.
   */
  onStateChange?: (state: SseState, reason?: SseEventReason) => void;
}

export interface UseNitroSseReturn {
  /** Underlying SseClient instance (null if uninitialized or failed) */
  client: SseClient | null;
  /** Whether the client instance has finished mounting and is ready */
  isReady: boolean;
  /** Current connection state */
  state: SseState;
  /** Why the stream entered the current `state` (`reconnecting` or `failed`); `undefined` otherwise */
  reason: SseEventReason | undefined;
  /**
   * How long the client waits before the retry it scheduled last (in ms); `undefined` when none is scheduled.
   * Start a countdown when `attempt` changes: two retries in a row can have the same delay.
   */
  retryDelayMs: number | undefined;
  /** The number of the retry it scheduled last, from 1; `undefined` when none is scheduled */
  attempt: number | undefined;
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
  /**
   * Replaces the static request headers; applies from the next connection attempt. Headers returned
   * by onBeforeRequest are still merged on top. A `Last-Event-ID` key has no effect: use
   * setLastProcessedId().
   *
   * The headers set here stay in effect, also for a client the hook re-creates, until the value of
   * the `headers` option changes; from then on the option's value applies again.
   */
  setHeaders: (headers: Record<string, string>) => void;
  /**
   * Set the `Last-Event-ID` sent on subsequent reconnects. Only applies once `isReady` is true
   * (before that it only logs a warning). The id is lost when the client is re-created (config
   * change); to resume on mount, pass `headers: { 'Last-Event-ID': savedId }`.
   */
  setLastProcessedId: (id: string) => void;
  /** Get connection statistics */
  getStats: () => SseStats | undefined;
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

/** The latest `state` event: the state, why it was entered, and the scheduled retry. */
type ConnectionState = Omit<SseStateEvent, 'type'>;

/** Only an event with a reason can describe a retry, so this clears both. */
function clearReason(prev: ConnectionState): ConnectionState {
  return prev.reason === undefined ? prev : { state: prev.state };
}

/**
 * Runs `action` on the client, then mirrors its state into React. The previous reason is dropped first, except
 * for `failed`: `stop()` leaves a failed stream `failed`, for the same reason. A reason delivered by a state
 * event during `action` (the Web driver can fail synchronously) is kept.
 */
function syncConnection(
  setConnection: Dispatch<SetStateAction<ConnectionState>>,
  client: SseClient,
  action: () => void
): void {
  setConnection((prev) => (prev.state === 'failed' ? prev : clearReason(prev)));
  action();
  const state = client.getState();
  setConnection((prev) => (prev.state === state ? prev : { state }));
}

/**
 * The signature of `useNitroSse`.
 */
export interface UseNitroSse {
  <TEvents extends SseEventMap = Record<string, unknown>, TMessage = unknown>(
    options: UseNitroSseOptions<TEvents, TMessage>
  ): UseNitroSseReturn;
}

type CreateClient = (options: SseClientOptions) => SseClient;

/**
 * Binds the hook to a client factory. Each entry file passes its own, so this module imports none:
 * a shared import of a module with `.native`/`.web` variants cannot be resolved under strict ESM.
 */
export function createUseNitroSse(createClient: CreateClient): UseNitroSse {
  return function useNitroSse<
    TEvents extends SseEventMap = Record<string, unknown>,
    TMessage = unknown
  >(options: UseNitroSseOptions<TEvents, TMessage>): UseNitroSseReturn {
    return useNitroSseWith(createClient, options);
  };
}

function useNitroSseWith<TEvents extends SseEventMap, TMessage>(
  createClient: CreateClient,
  options: UseNitroSseOptions<TEvents, TMessage>
): UseNitroSseReturn {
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
    onBatch,
    ...restConfig
  } = safeOptions;

  // Underlying client reference for imperative callbacks
  const clientRef = useRef<SseClient | null>(null);
  const [client, setClient] = useState<SseClient | null>(null);

  const [{ state, reason, retryDelayMs, attempt }, setConnection] =
    useState<ConnectionState>({ state: 'idle' });

  // Validate URL presence for connection guard
  const validUrl =
    typeof restConfig.url === 'string' && restConfig.url.trim().length > 0
      ? restConfig.url
      : null;
  const hasValidUrl = validUrl !== null;

  // Keep references to latest options and guard without causing teardown.
  // headersRef holds the headers in effect: the `headers` option, until setHeaders() replaces them;
  // a later change of the option's value takes over again.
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
      | 'onBatch'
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
    onBatch,
  });

  const droppedEventWarnerRef = useRef<WarnOncePerName | null>(null);
  const getDroppedEventWarner = useCallback((): WarnOncePerName => {
    if (!droppedEventWarnerRef.current) {
      droppedEventWarnerRef.current = new WarnOncePerName();
    }
    return droppedEventWarnerRef.current;
  }, []);
  const lastSyncedHeadersKeyRef = useRef<string | null>(null);
  const validUrlRef = useRef<string | null>(validUrl);
  const headersKey = safeSerializeConfig(headers);
  // The value of the `headers` option that headersRef last took over
  const adoptedHeadersKeyRef = useRef(headersKey);
  // True while the last attempt to create the client threw
  const creationFailedRef = useRef(false);
  // True while onError / onStateChange hear about that failure: setHeaders() then only asks for a retry
  const isReportingFailureRef = useRef(false);
  const retryRequestedRef = useRef(false);

  // Synchronize options, guard, and callback references after render commit without render-phase mutation
  useEffect(() => {
    if (adoptedHeadersKeyRef.current !== headersKey) {
      adoptedHeadersKeyRef.current = headersKey;
      headersRef.current = headers;
    }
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
      onBatch,
    };
  }, [
    headers,
    headersKey,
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
    onBatch,
  ]);

  const hasHeartbeat = Boolean(onHeartbeat);
  const hasBeforeRequest = Boolean(onBeforeRequest);
  const hasBatch = Boolean(onBatch);
  const configKey = safeSerializeConfig(restConfig);

  // One stable function: registered twice on a client, it is still called once per event
  const forwardHeartbeat = useCallback((e: SseHeartbeatEvent) => {
    callbacksRef.current.onHeartbeat?.(e);
  }, []);

  // Routes each message to onMessage / events[name]; reads the latest handlers on every event
  const routeMessage = useCallback(
    (e: SseMessageEvent) => {
      const name = toListenerName(e.event);
      if (isDefaultEventName(name)) {
        try {
          callbacksRef.current.onMessage?.(e as SseMessageEvent<TMessage>);
        } catch (err) {
          logError('[useNitroSse] Unhandled error in onMessage callback:', err);
        }
        return;
      }

      try {
        const customEvents = callbacksRef.current.events;
        // A key written exactly like the server's name wins; otherwise whitespace around it is ignored
        let handler: unknown;
        if (customEvents && typeof customEvents === 'object') {
          const hasKey = Object.prototype.hasOwnProperty;
          if (e.event !== undefined && hasKey.call(customEvents, e.event)) {
            handler = customEvents[e.event as keyof TEvents];
          } else if (name !== undefined && hasKey.call(customEvents, name)) {
            handler = customEvents[name as keyof TEvents];
          }
        }
        if (typeof handler === 'function') {
          (handler as (event: SseMessageEvent) => void)(e);
          return;
        }
        // A listener added on the returned client runs after this tap: an event it receives is not dropped
        const liveClient = clientRef.current as NitroSseClient | null;
        if (
          liveClient?._hasListener(LIFECYCLE_NAMES.has(name) ? 'message' : name)
        ) {
          return;
        }
        if (!callbacksRef.current.onBatch) {
          getDroppedEventWarner().warn(
            name,
            `[useNitroSse] Event "${name}" has no events handler and was dropped. Since v4 named events are no longer delivered to onMessage: add events: { '${name}': ... }.`
          );
        }
      } catch (err) {
        logError(
          `[useNitroSse] Unhandled error in events['${name}'] callback:`,
          err
        );
      }
    },
    [getDroppedEventWarner]
  );

  const tryCreateClient = useCallback(
    (url: string): void => {
      let clientInstance: SseClient | null = null;
      const unhandledErrorReporter = new UnhandledSseErrorReporter();
      try {
        const config: SseClientOptions = {
          ...restConfigRef.current,
          url,
          ...(headersRef.current !== undefined
            ? { headers: headersRef.current }
            : {}),
          onBeforeRequest: callbacksRef.current.onBeforeRequest
            ? async (context) => {
                return callbacksRef.current.onBeforeRequest!(context);
              }
            : undefined,
          onBatch: callbacksRef.current.onBatch
            ? (batch) => {
                callbacksRef.current.onBatch?.(batch);
              }
            : undefined,
        };

        clientInstance = createClient(config);
        droppedEventWarnerRef.current?.reset();
        clientRef.current = clientInstance;
        creationFailedRef.current = false;
        setClient(clientInstance);

        (clientInstance as NitroSseClient)._setMessageTap(routeMessage);

        clientInstance.addEventListener('error', (e) => {
          if (callbacksRef.current.onError) {
            unhandledErrorReporter.reset();
            callbacksRef.current.onError(e);
          } else if (!callbacksRef.current.onBatch) {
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

        // Also registered here, not only in the effect below, so forwarding is on before start()
        if (callbacksRef.current.onHeartbeat) {
          clientInstance.addEventListener('heartbeat', forwardHeartbeat);
        }

        clientInstance.addEventListener('state', (e) => {
          setConnection(e);
          callbacksRef.current.onStateChange?.(e.state, e.reason);
        });

        const startedClient = clientInstance;
        // A new client does not inherit the reason its predecessor failed for.
        setConnection(clearReason);
        syncConnection(setConnection, startedClient, () => {
          if (autoStart) {
            startedClient.start();
          }
        });
      } catch (e) {
        const errorMsg = e instanceof Error ? e.message : String(e);
        logError('[useNitroSse] Failed to initialize NitroSse client:', e);
        clientInstance?.dispose();
        clientRef.current = null;
        creationFailedRef.current = true;
        setClient(null);
        setConnection({ state: 'failed', reason: 'invalid_config' });
        isReportingFailureRef.current = true;
        try {
          try {
            callbacksRef.current.onError?.({
              type: 'error',
              message: errorMsg,
              reason: 'invalid_config',
            });
          } catch (err) {
            logError(
              '[useNitroSse] Unhandled error in onError during initialization failure:',
              err
            );
          }
          try {
            callbacksRef.current.onStateChange?.('failed', 'invalid_config');
          } catch (err) {
            logError(
              '[useNitroSse] Unhandled error in onStateChange during initialization failure:',
              err
            );
          }
        } finally {
          // Also if console.error throws (some test setups do): a stuck flag would block every later retry
          isReportingFailureRef.current = false;
        }
      }
    },
    [createClient, autoStart, forwardHeartbeat, routeMessage]
  );

  // Retries once if a callback of the failure set new headers. Only once: a callback that sets headers on every
  // failure would otherwise loop forever when the headers are not the cause (for example a missing native module).
  const initializeClient = useCallback(
    (url: string): void => {
      retryRequestedRef.current = false;
      tryCreateClient(url);
      if (retryRequestedRef.current && creationFailedRef.current) {
        tryCreateClient(url);
      }
    },
    [tryCreateClient]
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
      setConnection({ state: 'idle' });
      clientRef.current = null;
      creationFailedRef.current = false;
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
      // Nothing may create a client after unmount
      creationFailedRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    configKey,
    autoStart,
    hasBeforeRequest,
    hasBatch,
    hasValidUrl,
    initializeClient,
  ]);

  // Listen for heartbeats only while onHeartbeat is given: the listener is what turns forwarding on
  useEffect(() => {
    if (!client || client.isDisposed) return;
    if (!hasHeartbeat) {
      // initializeClient may have attached it before onHeartbeat was removed
      client.removeEventListener('heartbeat', forwardHeartbeat);
      return;
    }
    client.addEventListener('heartbeat', forwardHeartbeat);
    return () => {
      if (!client.isDisposed) {
        client.removeEventListener('heartbeat', forwardHeartbeat);
      }
    };
  }, [client, hasHeartbeat, forwardHeartbeat]);

  // Replace the static headers on the live client (no reconnect); `undefined` clears them. They are also kept for
  // a client created later. If the client could not be created, new headers are a reason to try again.
  const applyHeaders = useCallback(
    (newHeaders: Record<string, string> | undefined) => {
      if (clientRef.current) {
        try {
          clientRef.current.setHeaders(newHeaders ?? {});
        } catch (err) {
          logError('[useNitroSse] Failed to set headers:', err);
          return;
        }
      }
      headersRef.current = newHeaders;
      if (isReportingFailureRef.current) {
        retryRequestedRef.current = true;
      } else if (creationFailedRef.current && validUrlRef.current !== null) {
        initializeClient(validUrlRef.current);
      }
    },
    [initializeClient]
  );

  useEffect(() => {
    if (lastSyncedHeadersKeyRef.current === headersKey) {
      return;
    }
    lastSyncedHeadersKeyRef.current = headersKey;
    applyHeaders(headersRef.current);
  }, [headersKey, applyHeaders]);

  // Imperative control callbacks wrapped in useCallback for stable references
  const start = useCallback(() => {
    if (clientRef.current) {
      try {
        const current = clientRef.current;
        syncConnection(setConnection, current, () => current.start());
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
        const current = clientRef.current;
        syncConnection(setConnection, current, () => current.stop());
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
        const current = clientRef.current;
        syncConnection(setConnection, current, () => current.restart());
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

  return {
    client: client ?? clientRef.current,
    isReady: Boolean(client ?? clientRef.current),
    state,
    reason,
    retryDelayMs,
    attempt,
    start,
    stop,
    restart,
    flush,
    setHeaders: applyHeaders,
    setLastProcessedId,
    getStats,
  };
}
