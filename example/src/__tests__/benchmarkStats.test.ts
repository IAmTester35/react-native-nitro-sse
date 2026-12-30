import { aggregateRuns } from '../benchmarkStats';
import type { BenchmarkResult } from '../sseBenchmark';

function run(latencyMs: number, failure?: string): BenchmarkResult {
  return {
    name: 'scenario',
    targetRate: 100,
    payloadSize: 64,
    batchingIntervalMs: 0,
    autoParseJSON: false,
    expectedEvents: 100,
    totalEvents: failure ? 0 : 100,
    deliveryRatePercent: failure ? 0 : 100,
    totalBatches: 1,
    durationMs: 1000,
    throughput: failure ? 0 : 100,
    dataRateKBps: 1,
    totalBytesReceived: 1,
    avgBatchSize: '1.0',
    clockErrorMs: 0,
    startup: { firstLatenciesMs: [] },
    latency: {
      avgMs: latencyMs,
      minMs: latencyMs,
      p50Ms: latencyMs,
      p95Ms: latencyMs,
      p99Ms: latencyMs,
      maxMs: latencyMs,
      stdDevMs: 0,
    },
    hermesMetrics: {
      gcCountDelta: 0,
      gcCpuTimeDeltaMs: 0,
      allocatedBytesDeltaKB: 0,
      liveHeapDeltaKB: 0,
      totalAllocatedBytesDeltaKB: 0,
      bytesPerEvent: 0,
      finalHeapSizeKB: 0,
    },
    failure,
  };
}

describe('aggregateRuns', () => {
  it('leaves failed runs out of the statistics but reports them', () => {
    const runs = [run(10), run(0, 'timeout'), run(20)];
    const result = aggregateRuns(runs);

    expect(result.latency.avgMs).toBe(15);
    expect(result.latency.minMs).toBe(10);
    expect(result.throughput).toBe(100);
    expect(result.deliveryRatePercent).toBe(100);
    expect(result.stdDev?.latencyAvgMs).toBe(7.1);
    expect(result.failedRuns).toBe(1);
    expect(result.failure).toBeUndefined();
    expect(result.runs).toBe(runs);
  });

  it('marks a scenario as failed when every run failed', () => {
    const result = aggregateRuns([run(0, 'timeout'), run(0, 'refused')]);

    expect(result.failure).toBe('timeout');
    expect(result.failedRuns).toBe(2);
    expect(result.stdDev).toBeUndefined();
  });

  it('reports no spread when a single run succeeded', () => {
    const result = aggregateRuns([run(10), run(0, 'timeout')]);

    expect(result.latency.avgMs).toBe(10);
    expect(result.failedRuns).toBe(1);
    expect(result.stdDev).toBeUndefined();
  });
});
