import type {
  BenchmarkResult,
  BenchmarkStdDev,
  LatencyMetrics,
} from './sseBenchmark';

const round = (value: number, digits = 0): number => {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
};

const mean = (values: number[]): number =>
  values.length === 0 ? 0 : values.reduce((sum, v) => sum + v, 0) / values.length;

/** Sample standard deviation (n - 1). */
function calcStdDev(values: number[]): number {
  if (values.length <= 1) return 0;
  const avg = mean(values);
  const variance =
    values.reduce((sum, v) => sum + (v - avg) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

/** Fisher-Yates shuffle; returns a new array. */
export function shuffle<T>(items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/**
 * Fixed-size 1 ms latency histogram. `record` allocates nothing, so sampling does not pollute the
 * Hermes heap metrics. Negative samples are kept: they expose clock-offset error instead of hiding it.
 */
export class LatencyHistogram {
  private static readonly MIN_MS = -100;
  private static readonly MAX_MS = 1000;

  private readonly buckets = new Uint32Array(
    LatencyHistogram.MAX_MS - LatencyHistogram.MIN_MS + 1
  );
  private count = 0;
  private sum = 0;
  private sumOfSquares = 0;
  private min = Infinity;
  private max = -Infinity;

  record(latencyMs: number): void {
    const clamped = Math.min(
      LatencyHistogram.MAX_MS,
      Math.max(LatencyHistogram.MIN_MS, Math.round(latencyMs))
    );
    const index = clamped - LatencyHistogram.MIN_MS;
    this.buckets[index] = (this.buckets[index] ?? 0) + 1;
    this.count++;
    this.sum += latencyMs;
    this.sumOfSquares += latencyMs * latencyMs;
    if (latencyMs < this.min) this.min = latencyMs;
    if (latencyMs > this.max) this.max = latencyMs;
  }

  summarize(): LatencyMetrics {
    if (this.count === 0) {
      return { avgMs: 0, minMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, stdDevMs: 0 };
    }
    const avg = this.sum / this.count;
    const variance =
      this.count > 1
        ? Math.max(0, this.sumOfSquares - this.count * avg * avg) / (this.count - 1)
        : 0;
    return {
      avgMs: round(avg, 1),
      minMs: round(this.min, 1),
      p50Ms: this.percentile(0.5),
      p95Ms: this.percentile(0.95),
      p99Ms: this.percentile(0.99),
      maxMs: round(this.max, 1),
      stdDevMs: round(Math.sqrt(variance), 1),
    };
  }

  private percentile(fraction: number): number {
    const target = Math.floor(this.count * fraction);
    let seen = 0;
    for (let i = 0; i < this.buckets.length; i++) {
      seen += this.buckets[i] ?? 0;
      if (seen > target) return i + LatencyHistogram.MIN_MS;
    }
    return LatencyHistogram.MAX_MS;
  }
}

/**
 * Combines repeated runs of one scenario. Every metric is the mean across runs, except `latency.minMs`,
 * `latency.maxMs` and `clockErrorMs`, which are the extremes. `stdDev` is the spread between runs and is
 * absent for a single run, where no such spread exists. Failed runs are only counted, in `failedRuns`.
 */
export function aggregateRuns(allRuns: BenchmarkResult[]): BenchmarkResult {
  const succeeded = allRuns.filter((r) => r.failure === undefined);
  const failedRuns = allRuns.length - succeeded.length;
  // With no success there is nothing to average: the first run carries its `failure`
  const runs = succeeded.length > 0 ? succeeded : allRuns.slice(0, 1);
  const first = runs[0];
  if (!first) throw new Error('aggregateRuns: no runs to aggregate');
  if (allRuns.length === 1) return { ...first, failedRuns };
  if (runs.length === 1) return { ...first, failedRuns, runs: allRuns };

  type Pick = (r: BenchmarkResult) => number;
  const avg = (pick: Pick, digits = 0) => round(mean(runs.map(pick)), digits);
  const sd = (pick: Pick, digits = 0) => round(calcStdDev(runs.map(pick)), digits);
  const avgOptional = (pick: (r: BenchmarkResult) => number | undefined) => {
    const values = runs.map(pick).filter((v): v is number => v !== undefined);
    return values.length > 0 ? round(mean(values), 1) : undefined;
  };

  const stdDev: BenchmarkStdDev = {
    throughput: sd((r) => r.throughput, 1),
    dataRateKBps: sd((r) => r.dataRateKBps),
    latencyAvgMs: sd((r) => r.latency.avgMs, 1),
    latencyP50Ms: sd((r) => r.latency.p50Ms, 1),
    latencyP95Ms: sd((r) => r.latency.p95Ms, 1),
    latencyP99Ms: sd((r) => r.latency.p99Ms, 1),
    latencyMaxMs: sd((r) => r.latency.maxMs, 1),
    gcCpuTimeDeltaMs: sd((r) => r.hermesMetrics.gcCpuTimeDeltaMs, 2),
    totalAllocatedBytesDeltaKB: sd((r) => r.hermesMetrics.totalAllocatedBytesDeltaKB),
    bytesPerEvent: sd((r) => r.hermesMetrics.bytesPerEvent),
  };

  return {
    name: first.name,
    targetRate: first.targetRate,
    payloadSize: first.payloadSize,
    batchingIntervalMs: first.batchingIntervalMs,
    autoParseJSON: first.autoParseJSON,
    jsParseJSON: first.jsParseJSON,
    expectedEvents: first.expectedEvents,
    totalEvents: avg((r) => r.totalEvents),
    deliveryRatePercent: avg((r) => r.deliveryRatePercent, 1),
    totalBatches: avg((r) => r.totalBatches),
    durationMs: avg((r) => r.durationMs),
    throughput: avg((r) => r.throughput, 1),
    dataRateKBps: avg((r) => r.dataRateKBps),
    totalBytesReceived: avg((r) => r.totalBytesReceived),
    avgBatchSize: avg((r) => Number(r.avgBatchSize), 1).toFixed(1),
    clockErrorMs: Math.max(...runs.map((r) => r.clockErrorMs)),
    startup: {
      timeToFirstByteMs: avgOptional((r) => r.startup.timeToFirstByteMs),
      openMs: avgOptional((r) => r.startup.openMs),
      firstEventMs: avgOptional((r) => r.startup.firstEventMs),
      // Per-event values only make sense within one run: see `runs`
      firstLatenciesMs: [],
    },
    latency: {
      avgMs: avg((r) => r.latency.avgMs, 1),
      minMs: Math.min(...runs.map((r) => r.latency.minMs)),
      p50Ms: avg((r) => r.latency.p50Ms, 1),
      p95Ms: avg((r) => r.latency.p95Ms, 1),
      p99Ms: avg((r) => r.latency.p99Ms, 1),
      maxMs: Math.max(...runs.map((r) => r.latency.maxMs)),
      stdDevMs: avg((r) => r.latency.stdDevMs, 1),
    },
    hermesMetrics: {
      gcCountDelta: avg((r) => r.hermesMetrics.gcCountDelta, 1),
      gcCpuTimeDeltaMs: avg((r) => r.hermesMetrics.gcCpuTimeDeltaMs, 2),
      allocatedBytesDeltaKB: avg((r) => r.hermesMetrics.allocatedBytesDeltaKB),
      liveHeapDeltaKB: avg((r) => r.hermesMetrics.liveHeapDeltaKB),
      totalAllocatedBytesDeltaKB: avg((r) => r.hermesMetrics.totalAllocatedBytesDeltaKB),
      bytesPerEvent: avg((r) => r.hermesMetrics.bytesPerEvent),
      finalHeapSizeKB: avg((r) => r.hermesMetrics.finalHeapSizeKB),
    },
    failedRuns,
    stdDev,
    runs: allRuns,
  };
}
