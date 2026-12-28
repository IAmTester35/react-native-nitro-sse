import { Platform } from 'react-native';
import { NitroSseClient } from './NitroSseClient';
import { FetchSseDriver } from './FetchSseDriver';
import { NitroSseModuleNotFoundError } from './NitroSseError';
import { createNitroSse as createNativeNitroSse } from './createNitroSse.native';
import type { SseClient, SseClientOptions } from './SseInterface';

/**
 * Creates and configures an SSE client with typed event listeners (`addEventListener`) and an optional
 * `onBatch` callback. Does not start it.
 *
 * @param options Connection config and JS-only options (`onBeforeRequest`, `onBatch`, `autoParseJSON`).
 * @returns An SseClient instance wrapping the native NitroSse implementation, or FetchSseDriver on Web.
 * @throws {NitroSseModuleNotFoundError} If the native NitroSse module cannot be found on iOS/Android.
 * @throws {NitroSseValidationError} If `options` are invalid.
 */
export function createNitroSse(options: SseClientOptions): SseClient {
  try {
    return createNativeNitroSse(options);
  } catch (error) {
    if (Platform.OS === 'web' && error instanceof NitroSseModuleNotFoundError) {
      return new NitroSseClient(
        (...args) => new FetchSseDriver(...args),
        options
      );
    }
    throw error;
  }
}
