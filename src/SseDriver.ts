import type { NitroSse, SseEvent as WireSseEvent } from './NitroSse.nitro';
import type {
  SseClientOptions,
  SseConfig,
  SseEvent,
  SseState,
  SseStats,
} from './SseInterface';

/** The longest delay `setTimeout` supports; a longer one fires at once. OkHttp's timeouts have the same limit. */
export const MAX_TIMER_MS = 2_147_483_647;

/**
 * Internal execution strategy driving the SSE lifecycle.
 */
export interface SseDriver {
  start(): void;
  stop(): void;
  restart(): void;
  flush(): void;
  getStats(): SseStats;
  getState(): SseState;
  /** Replaces the static request headers; applies from the next connection attempt. */
  setHeaders(headers: Record<string, string>): void;
  /** Forward `heartbeat` events (SSE `:` comments) to the sink; off by default. Stats are unaffected. */
  setHeartbeatEventsEnabled(enabled: boolean): void;
  setLastProcessedId(id: string): void;
  dispose(): void;
}

/** `SseConfig`, which native reads, plus the option only the Web driver reads. */
export type SseDriverConfig = SseConfig & Pick<SseClientOptions, 'credentials'>;

/**
 * Creates a configured, idle driver that hands its events to `dispatchEvents`.
 * `config` must already be normalized by `validateConfig`.
 */
export type SseDriverFactory = (
  config: SseDriverConfig,
  dispatchEvents: (events: SseEvent[]) => void,
  onBeforeRequest?: () => Promise<Record<string, string>>
) => SseDriver;

/** Every field of the wire struct except `type`; the compiler rejects a missing or unknown key. */
const WIRE_FIELDS = Object.keys({
  data: true,
  id: true,
  event: true,
  message: true,
  statusCode: true,
  retry: true,
  state: true,
  reason: true,
  retryDelayMs: true,
  attempt: true,
} satisfies Record<Exclude<keyof WireSseEvent, 'type'>, true>) as Exclude<
  keyof WireSseEvent,
  'type'
>[];

/**
 * The JSI struct is flat: native fills the fields of the event's kind and Nitro delivers every other
 * field as a key holding `undefined`. Copying only the fields that are set gives the event the shape
 * its type declares, as on Web, so `'statusCode' in event` and `Object.keys(event)` can be trusted.
 */
function toSseEvent(wire: WireSseEvent): SseEvent {
  const event: Record<string, unknown> = { type: wire.type };
  for (let i = 0; i < WIRE_FIELDS.length; i++) {
    const field = WIRE_FIELDS[i]!;
    const value = wire[field];
    if (value !== undefined) event[field] = value;
  }
  return event as unknown as SseEvent;
}

/**
 * Driver delegating all operations to the native JSI NitroSse module.
 */
export class NativeDriver implements SseDriver {
  private _isDisposed = false;

  constructor(
    private _native: NitroSse,
    config: SseConfig,
    dispatchEvents: (events: SseEvent[]) => void,
    onBeforeRequest?: () => Promise<Record<string, string>>
  ) {
    const onEvent = (events: WireSseEvent[]): void => {
      const converted = new Array<SseEvent>(events.length);
      for (let i = 0; i < events.length; i++) {
        converted[i] = toSseEvent(events[i]!);
      }
      try {
        dispatchEvents(converted);
      } finally {
        // A disposed HybridObject throws on every call, and a listener may have disposed it
        if (!this._isDisposed) this._native.acknowledgeBatch();
      }
    };
    if (onBeforeRequest !== undefined) {
      this._native.setup(config, onEvent, onBeforeRequest);
    } else {
      this._native.setup(config, onEvent);
    }
  }

  start(): void {
    this._native.start();
  }

  stop(): void {
    this._native.stop();
  }

  restart(): void {
    this._native.restart();
  }

  flush(): void {
    this._native.flush();
  }

  getStats(): SseStats {
    return this._native.getStats();
  }

  getState(): SseState {
    return this._native.getState();
  }

  setHeaders(headers: Record<string, string>): void {
    this._native.setHeaders(headers);
  }

  setHeartbeatEventsEnabled(enabled: boolean): void {
    this._native.setHeartbeatEventsEnabled(enabled);
  }

  setLastProcessedId(id: string): void {
    this._native.setLastProcessedId(id);
  }

  dispose(): void {
    // Note: dispose() is a built-in method provided by the HybridObject base class in react-native-nitro-modules
    // (registered on the JSI prototype via HybridObject::loadHybridMethods in C++). It forwards to native
    // dispose() implementations (NitroSse.swift and NitroSse.kt) without needing to be re-declared in NitroSse.nitro.ts.
    this._isDisposed = true;
    if (typeof this._native.dispose === 'function') {
      this._native.dispose();
    }
  }
}

/** Value of the first `Last-Event-ID` header (case-insensitive key match); an empty value yields `undefined`. */
export function findLastEventIdHeader(
  headers?: Record<string, string>
): string | undefined {
  if (!headers) return undefined;
  const entry = Object.entries(headers).find(
    ([k]) => k.toLowerCase() === 'last-event-id'
  );
  return entry && entry[1] !== '' ? entry[1] : undefined;
}
