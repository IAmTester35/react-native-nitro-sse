import { NitroModules } from 'react-native-nitro-modules';
import { NitroSseClient } from './NitroSseClient';
import { NativeDriver } from './SseDriver';
import { NitroSseModuleNotFoundError } from './NitroSseError';
import { devDebug } from './SseConsoleLogger';
import type { NitroSse } from './NitroSse.nitro';
import type { SseClient, SseClientOptions } from './SseInterface';

/**
 * Creates and configures an SSE client for iOS and Android using Nitro Modules (JSI). Does not start it.
 *
 * @param options Connection config and JS-only options (`onBeforeRequest`, `onBatch`, `autoParseJSON`).
 * @returns An SseClient instance backed by native NitroSse.
 * @throws {NitroSseModuleNotFoundError} If the native NitroSse module cannot be found.
 * @throws {NitroSseValidationError} If `options` are invalid; the native object is disposed first.
 */
export function createNitroSse(options: SseClientOptions): SseClient {
  let nativeSse: NitroSse | undefined;
  try {
    nativeSse = NitroModules.createHybridObject<NitroSse>('NitroSse');
  } catch {
    devDebug(
      'Native NitroSse not found. This might be a test environment or web.'
    );
  }

  if (nativeSse) {
    const native = nativeSse;
    try {
      return new NitroSseClient(
        (...args) => new NativeDriver(native, ...args),
        options
      );
    } catch (error) {
      native.dispose();
      throw error;
    }
  }

  throw new NitroSseModuleNotFoundError(
    'NitroSse: Native module not found. Ensure you have linked the library and built the app for iOS/Android.'
  );
}
