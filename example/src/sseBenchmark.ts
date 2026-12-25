import { Platform } from 'react-native';
import { createBenchmarkClient } from './benchmarkClient';
import { aggregateRuns, LatencyHistogram, shuffle } from './benchmarkStats';
import { CURRENT_LIBRARY_VERSION, getBenchmarkServerUrl } from './config';

/**
 * Bump when a change makes new numbers incomparable with earlier reports.
 * 2: throughput measured from the server's first emission, signed latency, interleaved repeated runs.
 *    Reports without `harnessVersion` are version 1.
 */
const HARNESS_VERSION = 2;
const DEFAULT_ITERATIONS = 5;
/** Lets React commit the progress update before a run starts, so rendering is not measured. */
const RENDER_SETTLE_MS = 500;
const CLOCK_SAMPLES = 10;
const CLOCK_RESOLUTION_MS = 1; // Date.now()
const FIRST_LATENCY_SAMPLES = 10;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

declare const HermesInternal:
  | {
    getInstrumentedStats?: () => {
      js_numGCs: number;
      js_gcCPUTime: number;
      js_allocatedBytes: number;
      js_heapSize: number;
      js_totalAllocatedBytes?: number;
    };
  }
  | undefined;

export interface BenchmarkScenario {
  name: string;
  targetRate: number; // events/sec
  batchingIntervalMs: number;
  autoParseJSON: boolean;
  jsParseJSON?: boolean; // When true (with autoParseJSON: false), runs JSON.parse(item.data) on the JS thread
  durationSec: number;
  payloadSize?: number;
}

export interface HermesMetrics {
  gcCountDelta: number;
  gcCpuTimeDeltaMs: number;
  allocatedBytesDeltaKB: number; // Net live heap change (final - initial). Can be negative when GC collects pre-existing garbage.
  liveHeapDeltaKB: number; // Clear alias for allocatedBytesDeltaKB
  totalAllocatedBytesDeltaKB: number; // True monotonic allocation churn (always >= 0)
  bytesPerEvent: number; // Average bytes allocated per event
  finalHeapSizeKB: number;
}

/** Server emit -> JS receive. Accurate to ± `BenchmarkResult.clockErrorMs`, so values can be negative. */
export interface LatencyMetrics {
  avgMs: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  stdDevMs: number; // Spread between events within a run (not between runs)
}

/** Spread between repeated runs of the same scenario. */
export interface BenchmarkStdDev {
  throughput: number;
  dataRateKBps: number;
  latencyAvgMs: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
  latencyP99Ms: number;
  latencyMaxMs: number;
  gcCpuTimeDeltaMs: number;
  totalAllocatedBytesDeltaKB: number;
  bytesPerEvent: number;
}

/**
 * Timeline of the stream start, for locating a start-up stall: a late `timeToFirstByteMs` points at the
 * network or native connect; a late `openMs` after an early first byte points at native -> JS delivery.
 */
export interface StartupMetrics {
  timeToFirstByteMs?: number; // Reported by native getStats()
  openMs?: number; // start() -> `open` event seen in JS
  firstEventMs?: number; // start() -> first data event seen in JS
  firstLatenciesMs: number[];
}

export interface BenchmarkResult {
  name: string;
  targetRate: number;
  payloadSize: number;
  batchingIntervalMs: number;
  autoParseJSON: boolean;
  jsParseJSON?: boolean;
  expectedEvents: number;
  totalEvents: number;
  deliveryRatePercent: number;
  totalBatches: number;
  durationMs: number; // Server's first emission -> last data event received in JS
  throughput: number;
  dataRateKBps: number;
  totalBytesReceived: number;
  avgBatchSize: string;
  clockErrorMs: number; // Maximum clock-offset error, see ClockCalibration.errorMarginMs
  startup: StartupMetrics;
  latency: LatencyMetrics;
  hermesMetrics: HermesMetrics;
  sequence?: number; // 1-based position of this run in the whole matrix
  failure?: string; // Set when the run ended by an error or the safety timeout
  failedRuns?: number;
  stdDev?: BenchmarkStdDev;
  runs?: BenchmarkResult[];
}

export interface BenchmarkMatrixOptions {
  iterations?: number;
  warmup?: boolean;
  scenarios?: BenchmarkScenario[];
}

export interface BenchmarkProgress {
  current: number;
  total: number;
  iteration: number;
  iterations: number;
  scenario: string;
}

export interface BenchmarkReport {
  harnessVersion: number;
  libraryVersion: string;
  platform: string;
  device: string;
  reactNativeVersion: string;
  buildType: 'debug' | 'release'; // From __DEV__, i.e. the JS bundle; it follows the native variant by default
  iterations: number;
  timestamp: number;
  results: BenchmarkResult[];
}

export const DEFAULT_BENCHMARK_SCENARIOS: BenchmarkScenario[] = [
  // Tier 1: 100 ev/s (Normal streaming load)
  {
    name: '100 ev/s | No-batch | Raw',
    targetRate: 100,
    batchingIntervalMs: 0,
    autoParseJSON: false,
    durationSec: 4,
  },
  {
    name: '100 ev/s | No-batch | JSON',
    targetRate: 100,
    batchingIntervalMs: 0,
    autoParseJSON: true,
    durationSec: 4,
  },
  {
    name: '100 ev/s | 50ms Batch | Raw',
    targetRate: 100,
    batchingIntervalMs: 50,
    autoParseJSON: false,
    durationSec: 4,
  },
  {
    name: '100 ev/s | 50ms Batch | JSON',
    targetRate: 100,
    batchingIntervalMs: 50,
    autoParseJSON: true,
    durationSec: 4,
  },

  // Tier 2: 1,000 ev/s (High-frequency / multi-channel)
  {
    name: '1,000 ev/s | No-batch | Raw',
    targetRate: 1000,
    batchingIntervalMs: 0,
    autoParseJSON: false,
    durationSec: 4,
  },
  {
    name: '1,000 ev/s | No-batch | JSON',
    targetRate: 1000,
    batchingIntervalMs: 0,
    autoParseJSON: true,
    durationSec: 4,
  },
  {
    name: '1,000 ev/s | 50ms Batch | Raw',
    targetRate: 1000,
    batchingIntervalMs: 50,
    autoParseJSON: false,
    durationSec: 4,
  },
  {
    name: '1,000 ev/s | 50ms Batch | JSON',
    targetRate: 1000,
    batchingIntervalMs: 50,
    autoParseJSON: true,
    durationSec: 4,
  },

  // Tier 3: 5,000 ev/s (Heavy stress / Burst)
  {
    name: '5,000 ev/s | No-batch | Raw',
    targetRate: 5000,
    batchingIntervalMs: 0,
    autoParseJSON: false,
    durationSec: 4,
  },
  {
    name: '5,000 ev/s | No-batch | JSON',
    targetRate: 5000,
    batchingIntervalMs: 0,
    autoParseJSON: true,
    durationSec: 4,
  },
  {
    name: '5,000 ev/s | 50ms Batch | Raw',
    targetRate: 5000,
    batchingIntervalMs: 50,
    autoParseJSON: false,
    durationSec: 4,
  },
  {
    name: '5,000 ev/s | 50ms Batch | JSON',
    targetRate: 5000,
    batchingIntervalMs: 50,
    autoParseJSON: true,
    durationSec: 4,
  },

  // Tier 4: 10,000 ev/s (Peak / Extreme throughput)
  {
    name: '10,000 ev/s | 50ms Batch | Raw',
    targetRate: 10000,
    batchingIntervalMs: 50,
    autoParseJSON: false,
    durationSec: 4,
  },
  {
    name: '10,000 ev/s | 50ms Batch | JSON',
    targetRate: 10000,
    batchingIntervalMs: 50,
    autoParseJSON: true,
    durationSec: 4,
  },
];

/**
 * Payload copy & JSON parsing comparison matrix (1 KB, 100 KB, 1 MB).
 * Compares Raw (no parse) vs JS JSON.parse in the callback vs autoParseJSON (JSON.parse in the client).
 */
export const PAYLOAD_BENCHMARK_SCENARIOS: BenchmarkScenario[] = [
  // 1 KB Payload (500 ev/s -> ~500 KB/s)
  {
    name: '1 KB | 500 ev/s | Raw',
    targetRate: 500,
    payloadSize: 1024,
    batchingIntervalMs: 0,
    autoParseJSON: false,
    jsParseJSON: false,
    durationSec: 4,
  },
  {
    name: '1 KB | 500 ev/s | JS JSON.parse',
    targetRate: 500,
    payloadSize: 1024,
    batchingIntervalMs: 0,
    autoParseJSON: false,
    jsParseJSON: true,
    durationSec: 4,
  },
  {
    name: '1 KB | 500 ev/s | Auto JSON',
    targetRate: 500,
    payloadSize: 1024,
    batchingIntervalMs: 0,
    autoParseJSON: true,
    jsParseJSON: false,
    durationSec: 4,
  },

  // 100 KB Payload (50 ev/s -> ~5 MB/s)
  {
    name: '100 KB | 50 ev/s | Raw',
    targetRate: 50,
    payloadSize: 102400,
    batchingIntervalMs: 0,
    autoParseJSON: false,
    jsParseJSON: false,
    durationSec: 4,
  },
  {
    name: '100 KB | 50 ev/s | JS JSON.parse',
    targetRate: 50,
    payloadSize: 102400,
    batchingIntervalMs: 0,
    autoParseJSON: false,
    jsParseJSON: true,
    durationSec: 4,
  },
  {
    name: '100 KB | 50 ev/s | Auto JSON',
    targetRate: 50,
    payloadSize: 102400,
    batchingIntervalMs: 0,
    autoParseJSON: true,
    jsParseJSON: false,
    durationSec: 4,
  },

  // 1 MB Payload (10 ev/s -> ~10 MB/s)
  {
    name: '1 MB | 10 ev/s | Raw',
    targetRate: 10,
    payloadSize: 1048576,
    batchingIntervalMs: 0,
    autoParseJSON: false,
    jsParseJSON: false,
    durationSec: 4,
  },
  {
    name: '1 MB | 10 ev/s | JS JSON.parse',
    targetRate: 10,
    payloadSize: 1048576,
    batchingIntervalMs: 0,
    autoParseJSON: false,
    jsParseJSON: true,
    durationSec: 4,
  },
  {
    name: '1 MB | 10 ev/s | Auto JSON',
    targetRate: 10,
    payloadSize: 1048576,
    batchingIntervalMs: 0,
    autoParseJSON: true,
    jsParseJSON: false,
    durationSec: 4,
  },
];

/**
 * Re-export server host resolver for backward compatibility.
 */
export const getDefaultServerHost = getBenchmarkServerUrl;

export interface ClockCalibration {
  offsetMs: number;
  rttMs: number;
  errorMarginMs: number; // ± (RTT / 2 + Date.now() resolution)
}

/**
 * Calibrates clock offset between client and benchmark server using Cristian's algorithm.
 * offset = clientTime - (serverTime + RTT / 2)
 * The sample with the smallest RTT has the tightest error bound, so it is the one kept.
 * @throws If the server cannot be reached: without an offset every latency would be meaningless.
 */
export async function calibrateClockOffset(
  serverHost: string = getBenchmarkServerUrl(),
  samples: number = CLOCK_SAMPLES
): Promise<ClockCalibration> {
  let best: ClockCalibration | null = null;
  for (let i = 0; i < samples; i++) {
    try {
      const t0 = Date.now();
      const res = await fetch(`${serverHost}/health`);
      const t1 = Date.now();
      const data = (await res.json()) as { serverTime?: number };
      const rttMs = t1 - t0;
      if (
        typeof data?.serverTime === 'number' &&
        rttMs >= 0 &&
        (best === null || rttMs < best.rttMs)
      ) {
        best = {
          offsetMs: t0 + rttMs / 2 - data.serverTime,
          rttMs,
          errorMarginMs: rttMs / 2 + CLOCK_RESOLUTION_MS,
        };
      }
    } catch {
      // Ignore individual network errors: any successful sample is enough
    }
  }
  if (best === null) {
    throw new Error(`Cannot reach benchmark server at ${serverHost}`);
  }
  return best;
}

/**
 * Formats a benchmark result into a readable multi-line summary string.
 */
export function formatBenchmarkResult(r: BenchmarkResult): string {
  const tpStr = r.stdDev?.throughput
    ? `${r.throughput.toLocaleString()} ± ${r.stdDev.throughput}`
    : r.throughput.toLocaleString();
  const latAvgStr = r.stdDev
    ? `${r.latency.avgMs} ± ${r.stdDev.latencyAvgMs}ms`
    : `${r.latency.avgMs}ms`;

  const lines = [
    `[${r.name}]`,
    `Throughput: ${tpStr} ev/s (${r.dataRateKBps.toLocaleString()} KB/s) | Delivery: ${r.deliveryRatePercent}%`,
    `Latency: p50 ${r.latency.p50Ms}ms | avg ${latAvgStr} | p95 ${r.latency.p95Ms}ms | p99 ${r.latency.p99Ms}ms | max ${r.latency.maxMs}ms (clock ±${r.clockErrorMs}ms)`,
    `Startup: TTFB ${r.startup.timeToFirstByteMs ?? '-'}ms | open ${r.startup.openMs ?? '-'}ms | first event ${r.startup.firstEventMs ?? '-'}ms`,
    `Batches: ${r.totalBatches.toLocaleString()} (avg size: ${r.avgBatchSize})`,
    `Hermes GCs: +${r.hermesMetrics.gcCountDelta} (${r.hermesMetrics.gcCpuTimeDeltaMs}ms CPU)`,
    `Alloc Churn: +${r.hermesMetrics.totalAllocatedBytesDeltaKB.toLocaleString()} KB (${r.hermesMetrics.bytesPerEvent} B/ev)`,
    `Live Heap Δ: ${r.hermesMetrics.allocatedBytesDeltaKB >= 0 ? '+' : ''}${r.hermesMetrics.allocatedBytesDeltaKB} KB | Final: ${r.hermesMetrics.finalHeapSizeKB} KB`,
  ];
  return lines.join('\n');
}

/**
 * Runs a single benchmark scenario. The client is disposed before the promise resolves, so no native
 * thread, network monitor or HTTP client outlives its run.
 */
export async function runSingleScenario(
  scenario: BenchmarkScenario,
  serverHost: string = getBenchmarkServerUrl()
): Promise<BenchmarkResult> {
  // Recalibrated per run: emulator and host clocks drift apart over a long matrix
  const clock = await calibrateClockOffset(serverHost);

  return new Promise((resolve) => {
    const payloadSize = scenario.payloadSize ?? 128;
    const latency = new LatencyHistogram();
    const firstLatenciesMs: number[] = [];
    let eventCount = 0;
    let batchCount = 0;
    let startedAt = 0;
    let openMs: number | undefined;
    let firstEventMs: number | undefined;
    // Both in the server's clock
    let firstEmittedAt = 0;
    let lastReceivedAt = 0;
    let isSettled = false;

    const initialStats = HermesInternal?.getInstrumentedStats?.();
    const url = `${serverHost}/sse?rate=${scenario.targetRate}&duration=${scenario.durationSec}&size=${payloadSize}`;

    let safetyTimeout: ReturnType<typeof setTimeout>;

    const finish = (failure?: string) => {
      if (isSettled) return;
      isSettled = true;
      clearTimeout(safetyTimeout);

      const finalStats = HermesInternal?.getInstrumentedStats?.();
      const sseStats = sse.getStats();
      sse.stop();

      // Timed from the server's first emission, not from the first arrival: a late first event must not
      // shorten the window. The N events span N - 1 emission intervals.
      const durationMs = Math.max(1, Math.round(lastReceivedAt - firstEmittedAt));
      const intervals = Math.max(0, eventCount - 1);
      const throughput = Math.round((intervals / durationMs) * 1000 * 10) / 10;
      const bytesPerPayload = sseStats.totalBytesReceived / Math.max(1, eventCount);
      const expectedEvents = scenario.targetRate * scenario.durationSec;

      const initialTotalAlloc =
        initialStats?.js_totalAllocatedBytes ?? initialStats?.js_allocatedBytes ?? 0;
      const finalTotalAlloc =
        finalStats?.js_totalAllocatedBytes ?? finalStats?.js_allocatedBytes ?? 0;
      const totalAllocatedBytes = Math.max(0, finalTotalAlloc - initialTotalAlloc);
      const liveAllocatedDeltaKB = Math.round(
        ((finalStats?.js_allocatedBytes ?? 0) - (initialStats?.js_allocatedBytes ?? 0)) / 1024
      );
      // Hermes js_gcCPUTime is in seconds -> convert to milliseconds, round to 2 decimals
      const gcCpuSecDelta =
        (finalStats?.js_gcCPUTime ?? 0) - (initialStats?.js_gcCPUTime ?? 0);

      const result: BenchmarkResult = {
        name: scenario.name,
        targetRate: scenario.targetRate,
        payloadSize,
        batchingIntervalMs: scenario.batchingIntervalMs,
        autoParseJSON: scenario.autoParseJSON,
        jsParseJSON: scenario.jsParseJSON,
        expectedEvents,
        totalEvents: eventCount,
        deliveryRatePercent: Number(
          ((eventCount / Math.max(1, expectedEvents)) * 100).toFixed(1)
        ),
        totalBatches: batchCount,
        durationMs,
        throughput,
        dataRateKBps: Math.round((throughput * bytesPerPayload) / 1024),
        totalBytesReceived: sseStats.totalBytesReceived,
        avgBatchSize: (eventCount / Math.max(1, batchCount)).toFixed(1),
        clockErrorMs: clock.errorMarginMs,
        startup: {
          timeToFirstByteMs: sseStats.timeToFirstByteMs,
          openMs,
          firstEventMs,
          firstLatenciesMs,
        },
        latency: latency.summarize(),
        hermesMetrics: {
          gcCountDelta: (finalStats?.js_numGCs ?? 0) - (initialStats?.js_numGCs ?? 0),
          gcCpuTimeDeltaMs: Math.round(gcCpuSecDelta * 1000 * 100) / 100,
          allocatedBytesDeltaKB: liveAllocatedDeltaKB,
          liveHeapDeltaKB: liveAllocatedDeltaKB,
          totalAllocatedBytesDeltaKB: Math.round(totalAllocatedBytes / 1024),
          bytesPerEvent: Math.round(totalAllocatedBytes / Math.max(1, eventCount)),
          finalHeapSizeKB: Math.round((finalStats?.js_heapSize ?? 0) / 1024),
        },
        failure,
      };

      // finish() can run inside onBatch: let the client leave its dispatch loop before disposing it
      setTimeout(() => {
        try {
          sse.dispose();
        } finally {
          resolve(result);
        }
      }, 0);
    };

    const sse = createBenchmarkClient({
      url,
      batchingIntervalMs: scenario.batchingIntervalMs,
      autoParseJSON: scenario.autoParseJSON,
      onBatch: (batch) => {
        let hasDataInBatch = false;
        let serverClosed = false;

        // Filter and sample latency from benchmark data events only
        for (let i = 0; i < batch.length; i++) {
          const item = batch[i];
          if (item?.type === 'open') {
            openMs ??= Math.round(performance.now() - startedAt);
          }
          // Exclude lifecycle events (state, open, error)
          if (item?.type !== 'message') continue;

          // Bound string length check (< 128) so 100KB/1MB payloads are not scanned on every event
          const isCloseEvent =
            item.event === 'close' ||
            (item.data.length < 128 &&
              item.data.includes('"status":"finished"'));
          if (isCloseEvent) {
            serverClosed = true;
            continue;
          }

          firstEventMs ??= Math.round(performance.now() - startedAt);
          eventCount++;
          hasDataInBatch = true;

          // Extract timestamp:
          // 1. Auto JSON mode: the client already ran JSON.parse on the JS thread (autoParseJSON).
          // 2. JS JSON.parse mode: parses full JSON string on JS thread via Hermes JSON.parse.
          // 3. Raw mode: zero-allocation integer char-code scanning (baseline without full parse).
          let eventTs = 0;
          const autoParsed = item.parsedData;
          if (
            typeof autoParsed === 'object' &&
            autoParsed !== null &&
            'ts' in autoParsed &&
            typeof autoParsed.ts === 'number'
          ) {
            eventTs = autoParsed.ts;
          } else if (scenario.jsParseJSON) {
            try {
              const parsed = JSON.parse(item.data) as { ts?: number };
              if (typeof parsed.ts === 'number') {
                eventTs = parsed.ts;
              }
            } catch {
              // Ignore malformed JSON in benchmark
            }
          } else {
            const tsIdx = item.data.indexOf('"ts":');
            if (tsIdx !== -1) {
              let idx = tsIdx + 5;
              const len = item.data.length;
              while (idx < len && item.data.charCodeAt(idx) === 32) {
                idx++;
              }
              let num = 0;
              while (idx < len) {
                const code = item.data.charCodeAt(idx);
                if (code >= 48 && code <= 57) {
                  num = num * 10 + (code - 48);
                  idx++;
                } else {
                  break;
                }
              }
              eventTs = num;
            }
          }
          const receivedAt = Date.now() - clock.offsetMs;
          lastReceivedAt = receivedAt;
          if (eventCount === 1) {
            firstEmittedAt = eventTs > 0 ? eventTs : receivedAt;
          }
          if (eventTs > 0) {
            const latencyMs = receivedAt - eventTs;
            latency.record(latencyMs);
            if (firstLatenciesMs.length < FIRST_LATENCY_SAMPLES) {
              firstLatenciesMs.push(latencyMs);
            }
          }
        }

        if (hasDataInBatch) {
          batchCount++;
        }
        // The server's `event: close` is a named message, so the 'close' listener below does not see it
        if (serverClosed) {
          finish();
        }
      },
    });

    // Safety timeout in case close event isn't fired
    safetyTimeout = setTimeout(
      () => finish('timeout'),
      (scenario.durationSec + 4) * 1000
    );

    sse.addEventListener('close', () => {
      finish();
    });

    sse.addEventListener('error', (err) => {
      console.warn(`[Benchmark] Error during "${scenario.name}":`, err.message);
      setTimeout(() => finish(err.message ?? 'error'), 200);
    });

    startedAt = performance.now();
    sse.start();
  });
}

/** Primes the runtime, the network stack and each parse path with a payload large enough to matter. */
async function warmUp(serverHost: string): Promise<void> {
  console.log('[Benchmark] Warming up runtime and network pipeline...');
  const base = {
    targetRate: 50,
    payloadSize: 102400,
    batchingIntervalMs: 0,
    autoParseJSON: false,
    durationSec: 2,
  };
  const variants: BenchmarkScenario[] = [
    { ...base, name: 'Warmup Raw' },
    { ...base, name: 'Warmup JS JSON.parse', jsParseJSON: true },
    { ...base, name: 'Warmup Auto JSON', autoParseJSON: true },
  ];
  for (const variant of variants) {
    await runSingleScenario(variant, serverHost);
  }
  await sleep(1000);
}

function describeEnvironment() {
  const buildType: BenchmarkReport['buildType'] = __DEV__ ? 'debug' : 'release';
  if (Platform.OS !== 'android' && Platform.OS !== 'ios') {
    return { device: Platform.OS, reactNativeVersion: 'unknown', buildType };
  }
  const { major, minor, patch } = Platform.constants.reactNativeVersion;
  const device =
    Platform.OS === 'android'
      ? `${Platform.constants.Manufacturer} ${Platform.constants.Model} (Android ${Platform.constants.Release})`
      : `${Platform.constants.interfaceIdiom} (${Platform.constants.systemName} ${Platform.constants.osVersion})`;
  return { device, reactNativeVersion: `${major}.${minor}.${patch}`, buildType };
}

/**
 * Runs the benchmark matrix and reports to console + Node.js server.
 *
 * Runs are interleaved: each round runs every scenario once in a new random order, so slow drift
 * (thermal, emulator load, heap growth) spreads over all scenarios instead of biasing the last ones.
 * @throws If the benchmark server cannot be reached.
 */
export async function runSseBenchmarkMatrix(
  serverHost: string = getBenchmarkServerUrl(),
  onProgress?: (progress: BenchmarkProgress) => void,
  options?: BenchmarkMatrixOptions
): Promise<BenchmarkReport> {
  const scenarios = options?.scenarios ?? DEFAULT_BENCHMARK_SCENARIOS;
  const iterations = Math.max(1, options?.iterations ?? DEFAULT_ITERATIONS);
  const total = scenarios.length * iterations;

  if (options?.warmup ?? true) {
    await warmUp(serverHost);
  }

  const entries = scenarios.map((scenario) => ({
    scenario,
    runs: [] as BenchmarkResult[],
  }));
  let sequence = 0;
  for (let iteration = 1; iteration <= iterations; iteration++) {
    for (const { scenario, runs } of shuffle(entries)) {
      sequence++;
      console.log(
        `[Benchmark] Running [${sequence}/${total}] (round ${iteration}/${iterations}): ${scenario.name}...`
      );
      onProgress?.({
        current: sequence,
        total,
        iteration,
        iterations,
        scenario: scenario.name,
      });
      await sleep(RENDER_SETTLE_MS);

      runs.push({ ...(await runSingleScenario(scenario, serverHost)), sequence });

      // Cool down between runs and attempt GC stabilization
      (global as { gc?: () => void }).gc?.();
      // Adaptive cooldown: allow heavy throughput scenarios (>= 5,000 ev/s) adequate time to stabilize GC/socket buffers
      await sleep(scenario.targetRate >= 5000 ? 3000 : 1500);
    }
  }

  const report: BenchmarkReport = {
    harnessVersion: HARNESS_VERSION,
    libraryVersion: CURRENT_LIBRARY_VERSION,
    platform: Platform.OS,
    ...describeEnvironment(),
    iterations,
    timestamp: Date.now(),
    results: entries.map(({ runs }) => aggregateRuns(runs)),
  };

  // POST report back to the benchmark server terminal
  try {
    await fetch(`${serverHost}/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(report),
    });
    console.log('[Benchmark] Report submitted to benchmark server successfully.');
  } catch (err) {
    console.warn('[Benchmark] Could not send report to server:', (err as Error).message);
  }

  return report;
}
