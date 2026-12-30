import type { HybridObject } from 'react-native-nitro-modules';
import type {
  SseConfig,
  SseStats,
  SseState,
  SseEventReason,
} from './SseInterface';

/** Event types native can emit. `close` is synthesized in JS, so it is not on the wire. */
type SseEventType = 'open' | 'message' | 'error' | 'heartbeat' | 'state';

/**
 * Concrete SSE event representation passed across the JSI barrier.
 */
export interface SseEvent {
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
  /** The event ID, if provided. */
  id?: string;
  /** The event name, if provided (internal 'event' field in SSE). */
  event?: string;
  /** System message or error description. */
  message?: string;
  /** HTTP status code if applicable. */
  statusCode?: number;
  /** Server-requested retry delay in milliseconds. */
  retry?: number;
  /** The current connection state (only available if type is 'state'). */
  state?: SseState;
  /**
   * Why the stream failed or disconnected. Set on `error` events and on `state` events whose state is
   * `reconnecting` or `failed`; `undefined` otherwise.
   */
  reason?: SseEventReason;
  /** Delay before a scheduled retry in milliseconds, on its `reconnecting` state event. */
  retryDelayMs?: number;
  /** Number of a scheduled retry, on its `reconnecting` state event. */
  attempt?: number;
}

export interface NitroSse
  extends HybridObject<{ ios: 'swift'; android: 'kotlin' }> {
  /**
   * Configure SSE, event callback, and optional dynamic request interceptor.
   * Call it once per object, before anything else. Native does not check this or clean up a previous setup:
   * only `NativeDriver` calls it, in its constructor, and the package does not export this object.
   */
  setup(
    config: SseConfig,
    onEvent: (events: SseEvent[]) => void,
    onBeforeRequest?: () => Promise<Record<string, string>>
  ): void;

  /**
   * Start the SSE connection.
   */
  start(): void;

  /**
   * Stop the SSE connection.
   */
  stop(): void;

  /**
   * Set the last processed event ID.
   * Native will use this ID to resume connection if interrupted.
   */
  setLastProcessedId(id: string): void;

  /**
   * Replaces the static request headers; applies from the next connection attempt. Headers returned
   * by onBeforeRequest are still merged on top. A `Last-Event-ID` key has no effect: use
   * setLastProcessedId().
   */
  setHeaders(headers: Record<string, string>): void;

  /** Forward `heartbeat` events (SSE `:` comments) to JS. Off by default. Comments always reset
   *  readTimeoutMs and count in getStats() regardless of this flag. */
  setHeartbeatEventsEnabled(enabled: boolean): void;

  /**
   * Tells native that JS has finished with one `onEvent` batch; call exactly once per batch. Native stops
   * reading the network while too much event data is waiting for JS, and resumes as batches are acknowledged.
   */
  acknowledgeBatch(): void;

  /**
   * Get connection statistics.
   */
  getStats(): SseStats;
  /**
   * Manually flush the event buffer.
   * Useful when batching is enabled but you need to process pending events immediately.
   */
  flush(): void;

  /**
   * Force a reconnection.
   * This resets the connection state and attempts to reconnect immediately.
   */
  restart(): void;

  /**
   * Get the current state of the connection.
   */
  getState(): SseState;
}
