import { NitroSseClient } from './NitroSseClient';
import { FetchSseDriver } from './FetchSseDriver';
import type { SseClient, SseClientOptions } from './SseInterface';

/**
 * Creates and configures an SSE client for Web using WHATWG fetch() and ReadableStream. Does not start it.
 *
 * @param options Connection config and JS-only options (`onBeforeRequest`, `onBatch`, `autoParseJSON`,
 *   `namedEventDispatch`).
 * @returns An SseClient instance backed by FetchSseDriver.
 * @throws {NitroSseValidationError} If `options` are invalid.
 */
export function createNitroSse(options: SseClientOptions): SseClient {
  return new NitroSseClient(new FetchSseDriver(), options);
}
