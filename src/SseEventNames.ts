import type { SseLifecycleEventMap } from './SseInterface';

/** Lifecycle listener names: a server event using one of them is delivered to 'message' only. */
export const LIFECYCLE_NAMES: ReadonlySet<string> = new Set<
  keyof SseLifecycleEventMap
>(['open', 'error', 'close', 'heartbeat', 'state']);

/** An unnamed event and `event: message` are the same thing: the default `message` event. */
export function isDefaultEventName(
  name: string | undefined
): name is 'message' | undefined {
  return !name || name === 'message';
}

/**
 * The name an event is dispatched under. Listeners are registered under a trimmed name, so whitespace
 * around the server's event name is ignored here too; a name that is empty after that is unnamed.
 */
export function toListenerName(name: string | undefined): string | undefined {
  return name?.trim();
}
