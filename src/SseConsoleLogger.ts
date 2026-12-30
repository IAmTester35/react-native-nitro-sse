import type { SseErrorEvent } from './SseInterface';

declare const __DEV__: boolean | undefined;

/**
 * Returns true when running in a React Native development environment (`__DEV__ === true`).
 */
export function isDevEnvironment(): boolean {
  return typeof __DEV__ !== 'undefined' && __DEV__ === true;
}

/**
 * Emits a warning to the DevTools console in development builds only.
 */
export function devWarn(message: string, ...args: unknown[]): void {
  if (!isDevEnvironment()) return;
  console.warn(message, ...args);
}

/**
 * Emits a debug message to the DevTools console in development builds only.
 */
export function devDebug(message: string, ...args: unknown[]): void {
  if (!isDevEnvironment()) return;
  console.debug(message, ...args);
}

/**
 * Emits an error to the DevTools console (used for user-code exceptions and invalid options).
 */
export function logError(message: string, ...args: unknown[]): void {
  console.error(message, ...args);
}

const MAX_WARNED_NAMES = 100;

/**
 * Warns once per name in `__DEV__`. Stops tracking, and warning, after 100 distinct names, so a server
 * sending unbounded event names cannot grow memory or flood the console.
 */
export class WarnOncePerName {
  private _names = new Set<string>();

  warn(name: string, message: string): void {
    if (this._names.has(name) || this._names.size >= MAX_WARNED_NAMES) return;
    this._names.add(name);
    devWarn(message);
  }

  reset(): void {
    this._names.clear();
  }
}

/**
 * Reports unhandled native/driver SSE `error` events in `__DEV__` via `console.warn`
 * (avoiding RedBox overlays for transient reconnects) while deduplicating consecutive
 * identical error signatures to prevent reconnect-loop console spam.
 */
export class UnhandledSseErrorReporter {
  private _lastSignature: string | null = null;

  report(scope: '[NitroSse]' | '[useNitroSse]', event: SseErrorEvent): void {
    if (!isDevEnvironment()) return;

    const detail = event.message;
    const statusPart =
      event.statusCode !== undefined ? ` (status: ${event.statusCode})` : '';
    const signature = `${event.statusCode ?? ''}|${detail}`;

    if (this._lastSignature === signature) {
      return;
    }
    this._lastSignature = signature;

    const hint =
      scope === '[useNitroSse]'
        ? 'Provide an `onError` callback to handle stream errors.'
        : "Attach an `addEventListener('error', ...)` listener to handle stream errors.";

    const hasData = event.data !== undefined && event.data.length > 0;
    console.warn(
      `${scope} Unhandled SSE error: ${detail}${statusPart}. ${hint}`,
      {
        type: event.type,
        statusCode: event.statusCode,
        message: event.message,
        reason: event.reason,
        retry: event.retry,
        hasData,
        dataLength: event.data?.length ?? 0,
      }
    );
  }

  reset(): void {
    this._lastSignature = null;
  }
}
