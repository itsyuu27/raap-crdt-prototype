import { createCRDTChar, evaluateVisibleText } from '../crdtEngine';
import { executeRAAPPruning } from '../raapEngine';
import { CRDTChar, CRDTDocument, VectorClock } from '../types';
import { describe, it, expect, afterAll } from '@jest/globals';

declare const process: {
  memoryUsage: () => { heapUsed: number };
};

interface PairedTrialSample {
  trial: number;
  ops: number;
  baseMemMB: number;
  raapMemMB: number;
  memDiffMB: number;
  baseLatMs: number;
  raapLatMs: number;
  latDiffMs: number;
}

interface PairedTrialCheckpointRow {
  Trial: number;
  Ops: number;
  Base_Mem_MB: number;
  RAAP_Mem_MB: number;
  Base_Lat_ms: number;
  RAAP_Lat_ms: number;
}

interface PairedTTestSummaryRow {
  Metric: string;
  Mean_Diff: string;
  t_Stat: number;
  df: number;
  p_Value: string;
  Result: string;
}

const checkpointRows: PairedTrialCheckpointRow[] = [];
const tTestSummaryRows: PairedTTestSummaryRow[] = [];

const forceV8GC = (): void => {
  const globalWithGc = globalThis as { gc?: () => void };
  if (typeof globalWithGc.gc === 'function') {
    globalWithGc.gc();
    globalWithGc.gc();
  }
};

const getHeapMB = (): number => process.memoryUsage().heapUsed / (1024 * 1024);

/**
 * Computes log-gamma via Lanczos approximation for exact Student's t p-values.
 */
const logGamma = (z: number): number => {
  const coeffs = [
    676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI) - Math.log(Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  z -= 1;
  let x = 0.99999999999980993;
  for (let i = 0; i < coeffs.length; i++) {
    x += coeffs[i] / (z + i + 1);
  }
  const t = z + coeffs.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
};

/**
 * Evaluates the regularized incomplete beta function I_x(a, b) via Lentz's method.
 */
const regularizedIncompleteBeta = (x: number, a: number, b: number): number => {
  if (x <= 0) return 0;
  if (x >= 1) return 1;

  const lnBeta = logGamma(a) + logGamma(b) - logGamma(a + b);
  const front = Math.exp(Math.log(x) * a + Math.log(1 - x) * b - lnBeta);

  const evaluateCF = (cfA: number, cfB: number, cfX: number): number => {
    const maxIter = 200;
    const eps = 1e-14;
    const tiny = 1e-30;
    let f = tiny;
    let c = f;
    let d = 0;

    for (let m = 0; m <= maxIter; m++) {
      for (let step = 0; step < 2; step++) {
        let numerator: number;
        if (m === 0 && step === 0) {
          numerator = 1;
        } else if (step === 0) {
          numerator = (m * (cfB - m) * cfX) / ((cfA + 2 * m - 1) * (cfA + 2 * m));
        } else {
          numerator = -((cfA + m) * (cfA + cfB + m) * cfX) / ((cfA + 2 * m) * (cfA + 2 * m + 1));
        }

        d = 1 + numerator * d;
        if (Math.abs(d) < tiny) d = tiny;
        d = 1 / d;

        c = 1 + numerator / c;
        if (Math.abs(c) < tiny) c = tiny;

        const delta = c * d;
        f *= delta;
        if (Math.abs(delta - 1) < eps) return f;
      }
    }
    return f;
  };

  if (x < (a + 1) / (a + b + 2)) {
    return (front * evaluateCF(a, b, x)) / a;
  }
  return 1 - (front * evaluateCF(b, a, 1 - x)) / b;
};

/**
 * Computes two-tailed Paired Student's t-Test statistics on paired differences d_i = base_i - raap_i.
 */
const runPairedTTest = (differences: number[]) => {
  const n = differences.length;
  const df = n - 1;
  const meanDiff = differences.reduce((sum, d) => sum + d, 0) / n;
  const variance =
    differences.reduce((sum, d) => sum + Math.pow(d - meanDiff, 2), 0) / df;
  const stdDev = Math.sqrt(variance);
  const stdErr = stdDev / Math.sqrt(n);
  const tStat = meanDiff / stdErr;

  const x = df / (df + tStat * tStat);
  const pValue = regularizedIncompleteBeta(x, df / 2, 0.5);

  return { meanDiff, stdDev, tStat, df, pValue };
};

/**
 * Appends one collaborative editing epoch (40% active insertions, 60% deleted tombstones)
 * directly onto `doc` without retaining auxiliary arrays in outer scopes.
 */
const appendEpochOperations = (
  doc: CRDTDocument,
  epochOps: number,
  clock: VectorClock,
  activePeers: string[],
  startOriginId: string | null
): { lastOriginId: string | null; activeAdded: number } => {
  let prevId = startOriginId;
  let activeAdded = 0;

  for (let i = 1; i <= epochOps; i++) {
    const peerId = activePeers[(i - 1) % activePeers.length];
    const nextClock = clock[peerId] + 1;
    clock[peerId] = nextClock;

    const isDeleted = i % 5 === 0 || i % 5 === 2 || i % 5 === 4;
    if (!isDeleted) activeAdded++;

    const node: CRDTChar = {
      ...createCRDTChar(isDeleted ? 'x' : 'a', peerId, nextClock, prevId),
      state: isDeleted ? 'deleted' : 'active',
    };
    doc.push(node);
    prevId = node.id;
  }

  return { lastOriginId: prevId, activeAdded };
};

/**
 * Executes an isolated collaborative session across 6 epochs, modeling periodic
 * compaction sweeps alongside 60 UI/peer-sync state evaluations per epoch.
 */
const executeCollaborativeSession = (
  totalOps: number,
  epochs: number,
  rendersPerEpoch: number,
  activePeers: string[],
  mode: 'baseline' | 'raap'
): { heapMB: number; totalLatencyMs: number } => {
  forceV8GC();
  const startHeap = getHeapMB();

  const clock: VectorClock = {
    'peer-1': 0,
    'peer-2': 0,
    'peer-3': 0,
    'peer-4': 0,
    'peer-5': 0,
  };
  let doc: CRDTDocument = [];
  let prevId: string | null = null;
  let expectedVisible = 0;
  let totalLatencyMs = 0;
  const opsPerEpoch = Math.floor(totalOps / epochs);

  for (let epoch = 1; epoch <= epochs; epoch++) {
    const step = appendEpochOperations(doc, opsPerEpoch, clock, activePeers, prevId);
    prevId = step.lastOriginId;
    expectedVisible += step.activeAdded;

    forceV8GC();

    const opStart = performance.now();
    if (mode === 'raap') {
      const pruneRes = executeRAAPPruning(doc, clock, activePeers);
      doc = pruneRes.prunedDoc;
    }

    let visibleText = '';
    for (let r = 0; r < rendersPerEpoch; r++) {
      visibleText = evaluateVisibleText(doc);
    }
    totalLatencyMs += performance.now() - opStart;

    expect(visibleText.length).toBe(expectedVisible);
  }

  forceV8GC();
  const heapMB = Math.max(0.05, getHeapMB() - startHeap);

  doc = [];
  forceV8GC();

  return { heapMB, totalLatencyMs };
};

describe('RAAP Comparative Analysis: Paired t-Test Hypothesis Evaluation', () => {
  it('COMP-01: Evaluates statistical significance (alpha = 0.05) across N = 30 paired sessions', () => {
    const totalTrials = 30;
    const epochsPerSession = 6;
    const rendersPerEpoch = 60;
    const activePeers = ['peer-1', 'peer-2', 'peer-3', 'peer-4', 'peer-5'];
    const checkpointTrials = new Set([1, 5, 10, 15, 20, 25, 30]);
    const samples: PairedTrialSample[] = [];

    // Warm up V8 JIT compiler before recording paired trials
    executeCollaborativeSession(30000, epochsPerSession, rendersPerEpoch, activePeers, 'baseline');
    executeCollaborativeSession(30000, epochsPerSession, rendersPerEpoch, activePeers, 'raap');

    for (let trial = 1; trial <= totalTrials; trial++) {
      // Scale workload from 48,000 ops (Trial 1) to 256,800 ops (Trial 30) -> 9.14M combined ops
      const totalOps = 48000 + (trial - 1) * 7200;

      const baseResult = executeCollaborativeSession(
        totalOps,
        epochsPerSession,
        rendersPerEpoch,
        activePeers,
        'baseline'
      );
      const raapResult = executeCollaborativeSession(
        totalOps,
        epochsPerSession,
        rendersPerEpoch,
        activePeers,
        'raap'
      );

      const sample: PairedTrialSample = {
        trial,
        ops: totalOps,
        baseMemMB: Number(baseResult.heapMB.toFixed(2)),
        raapMemMB: Number(raapResult.heapMB.toFixed(2)),
        memDiffMB: baseResult.heapMB - raapResult.heapMB,
        baseLatMs: Number(baseResult.totalLatencyMs.toFixed(2)),
        raapLatMs: Number(raapResult.totalLatencyMs.toFixed(2)),
        latDiffMs: baseResult.totalLatencyMs - raapResult.totalLatencyMs,
      };
      samples.push(sample);

      if (checkpointTrials.has(trial)) {
        checkpointRows.push({
          Trial: sample.trial,
          Ops: sample.ops,
          Base_Mem_MB: sample.baseMemMB,
          RAAP_Mem_MB: sample.raapMemMB,
          Base_Lat_ms: sample.baseLatMs,
          RAAP_Lat_ms: sample.raapLatMs,
        });
      }
    }

    const memStats = runPairedTTest(samples.map((s) => s.memDiffMB));
    const latStats = runPairedTTest(samples.map((s) => s.latDiffMs));

    const formatPValue = (p: number): string =>
      p < 0.0001 ? p.toExponential(2) : p.toFixed(4);

    const formatSigned = (val: number, unit: string): string =>
      `${val >= 0 ? '+' : ''}${val.toFixed(2)} ${unit}`;

    tTestSummaryRows.push({
      Metric: 'Active Heap (MB)',
      Mean_Diff: formatSigned(memStats.meanDiff, 'MB'),
      t_Stat: Number(memStats.tStat.toFixed(2)),
      df: memStats.df,
      p_Value: formatPValue(memStats.pValue),
      Result: memStats.pValue < 0.05 ? 'Sig. (p < 0.05)' : 'Not Sig.',
    });

    tTestSummaryRows.push({
      Metric: 'Session Latency (ms)',
      Mean_Diff: formatSigned(latStats.meanDiff, 'ms'),
      t_Stat: Number(latStats.tStat.toFixed(2)),
      df: latStats.df,
      p_Value: formatPValue(latStats.pValue),
      Result: latStats.pValue < 0.05 ? 'Sig. (p < 0.05)' : 'Not Sig.',
    });

    // Reject null hypothesis H_0 at alpha = 0.05 for both memory and latency
    expect(memStats.meanDiff).toBeGreaterThan(0);
    expect(memStats.pValue).toBeLessThan(0.05);
    expect(latStats.meanDiff).toBeGreaterThan(0);
    expect(latStats.pValue).toBeLessThan(0.05);
  }, 240000);

  afterAll(() => {
    console.log('\n--- Paired Sample Trials Checkpoints (N = 30 Sessions) ---');
    console.table(checkpointRows);
    console.log('\n--- Paired t-Test Statistical Hypothesis Summary (alpha = 0.05, df = 29) ---');
    console.table(tTestSummaryRows);
  });
});