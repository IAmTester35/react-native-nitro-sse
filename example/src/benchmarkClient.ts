import {
  createNitroSse,
  type SseClient,
  type SseClientOptions,
} from 'react-native-nitro-sse';

type BenchmarkClientOptions = Pick<
  SseClientOptions,
  'url' | 'batchingIntervalMs' | 'autoParseJSON' | 'onBatch'
>;

/** The harness's only library-version-specific call: to benchmark a 3.x release, change just this file. */
export function createBenchmarkClient(options: BenchmarkClientOptions): SseClient {
  return createNitroSse(options);
}
