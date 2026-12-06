import { createCRDTChar, evaluateVisibleText } from '../crdtEngine';
import { executeRAAPPruning } from '../raapEngine';
import { CRDTDocument, VectorClock } from '../types';
import { describe, it, expect, afterAll } from '@jest/globals';

interface GcPerformanceEntry {
  duration: number;
  kind?: number;
  detail?: { kind?: number };
}

interface NodePerfHooksModule {
  PerformanceObserver: new (
    callback: (list: { getEntries: () => GcPerformanceEntry[] }) => void
  ) => {
    observe: (options: { entryTypes: string[] }) => void;
    disconnect: () => void;
  };
  constants: {
    NODE_PERFORMANCE_GC_MINOR: number;
    NODE_PERFORMANCE_GC_MAJOR: number;
    NODE_PERFORMANCE_GC_INCREMENTAL: number;
  };
}

declare const process: {
  memoryUsage: () => { heapUsed: number };
};
declare function require(id: 'perf_hooks'): NodePerfHooksModule;

const { PerformanceObserver: NodePerformanceObserver, constants } = require('perf_hooks');

interface PeriodicAuditRow {
  Cycle: number;
  Ops: number;
  Base_Total_ms: number;
  RAAP_Filter_ms: number;
  RAAP_GC_ms: number;
  RAAP_Total_ms: number;
  Status: 'PASS' | 'FAIL';
}

interface GcSummaryRow {
  Mode: 'Baseline' | 'RAAP-Enabled';
  Minor_GC: number;
  Major_GC: number;
  Total_GC_ms: number;
  Mean_Delay_ms: number;
  Peak_Delay_ms: number;
  Heap_MB: number;
}

const periodicAuditTable: PeriodicAuditRow[] = [];
const gcSummaryTable: GcSummaryRow[] = [];

const flushObserverTick = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), 5);
  });

const resetHeapBetweenModes = async (): Promise<void> => {
  const globalWithGc = globalThis as { gc?: () => void };
  if (typeof globalWithGc.gc === 'function') {
    globalWithGc.gc();
  }
  await flushObserverTick();
};

/**
 * Initializes a 15,000-character collaborative working document across 5 peers.
 */
const createWorkingDocument = (
  initialSize: number,
  vectorClock: VectorClock,
  activePeers: string[]
): { doc: CRDTDocument; lastOriginId: string | null } => {
  const doc: CRDTDocument = [];
  let prevId: string | null = null;

  for (let i = 1; i <= initialSize; i++) {
    const peerId = activePeers[(i - 1) % activePeers.length];
    const nextClock = vectorClock[peerId] + 1;
    vectorClock[peerId] = nextClock;

    const node = createCRDTChar('a', peerId, nextClock, prevId);
    doc.push(node);
    prevId = node.id;
  }

  return { doc, lastOriginId: prevId };
};

/**
 * Simulates sustained collaborative editing churn: deletes `halfOps` oldest active
 * characters (creating tombstones) and inserts `halfOps` new active characters.
 */
const applyEditChurnCycle = (
  doc: CRDTDocument,
  opsPerCycle: number,
  vectorClock: VectorClock,
  activePeers: string[],
  lastOriginId: string | null,
  scanCursor: number
): { lastOriginId: string | null; nextCursor: number } => {
  const halfOps = opsPerCycle / 2;
  let prevId = lastOriginId;

  // 1. Delete oldest active characters starting from scanCursor
  let deletedSoFar = 0;
  let cursor = scanCursor;
  while (cursor < doc.length && deletedSoFar < halfOps) {
    if (doc[cursor].state === 'active') {
      const peerId = activePeers[deletedSoFar % activePeers.length];
      vectorClock[peerId] += 1;
      doc[cursor] = { ...doc[cursor], state: 'deleted' };
      deletedSoFar++;
    }
    cursor++;
  }

  // 2. Insert new replacement characters
  for (let i = 1; i <= halfOps; i++) {
    const peerId = activePeers[(i - 1) % activePeers.length];
    const nextClock = vectorClock[peerId] + 1;
    vectorClock[peerId] = nextClock;

    const node = createCRDTChar('b', peerId, nextClock, prevId);
    doc.push(node);
    prevId = node.id;
  }

  return { lastOriginId: prevId, nextCursor: cursor };
};

describe('RAAP Garbage Collection Overhead: Periodic Latency Auditing', () => {
  it('GC-01: Audits localized structural filtering and V8 native GC delays across 50 cycles (1M Ops)', async () => {
    const totalCycles = 50;
    const initialDocSize = 15000;
    const opsPerCycle = 20000; // 1,000,000 cumulative edit/delete ops across 50 cycles
    const checkpoints = new Set([1, 10, 20, 30, 40, 50]);
    const activePeers = ['peer-1', 'peer-2', 'peer-3', 'peer-4', 'peer-5'];

    let currentGcPauseMs = 0;
    let minorGcCount = 0;
    let majorGcCount = 0;

    const gcObserver = new NodePerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        currentGcPauseMs += entry.duration;
        const gcKind = entry.detail?.kind ?? entry.kind;
        if (gcKind === constants.NODE_PERFORMANCE_GC_MINOR) {
          minorGcCount++;
        } else if (
          gcKind === constants.NODE_PERFORMANCE_GC_MAJOR ||
          gcKind === constants.NODE_PERFORMANCE_GC_INCREMENTAL
        ) {
          majorGcCount++;
        }
      }
    });
    gcObserver.observe({ entryTypes: ['gc'] });

    // --- 1. Unpruned Baseline Periodic Audit ---
    await resetHeapBetweenModes();
    const baseClock: VectorClock = {
      'peer-1': 0,
      'peer-2': 0,
      'peer-3': 0,
      'peer-4': 0,
      'peer-5': 0,
    };
    const baseInit = createWorkingDocument(initialDocSize, baseClock, activePeers);
    let baseDoc = baseInit.doc;
    let baseOrigin = baseInit.lastOriginId;
    let baseCursor = 0;
    const baseTotals: number[] = [];

    await flushObserverTick();
    minorGcCount = 0;
    majorGcCount = 0;
    let baseCumulativeGcMs = 0;

    for (let cycle = 1; cycle <= totalCycles; cycle++) {
      currentGcPauseMs = 0;
      const churn = applyEditChurnCycle(
        baseDoc,
        opsPerCycle,
        baseClock,
        activePeers,
        baseOrigin,
        baseCursor
      );
      baseOrigin = churn.lastOriginId;
      baseCursor = churn.nextCursor;

      const filterStart = performance.now();
      const visible = evaluateVisibleText(baseDoc);
      const filterMs = performance.now() - filterStart;

      await flushObserverTick();
      const gcMs = currentGcPauseMs;
      baseCumulativeGcMs += gcMs;

      expect(visible.length).toBe(initialDocSize);
      baseTotals.push(Number((filterMs + gcMs).toFixed(2)));
    }

    const baseMeanDelay = baseTotals.reduce((a, b) => a + b, 0) / totalCycles;
    const basePeakDelay = Math.max(...baseTotals);
    const baseFinalHeapMB = Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2));

    gcSummaryTable.push({
      Mode: 'Baseline',
      Minor_GC: minorGcCount,
      Major_GC: majorGcCount,
      Total_GC_ms: Number(baseCumulativeGcMs.toFixed(2)),
      Mean_Delay_ms: Number(baseMeanDelay.toFixed(2)),
      Peak_Delay_ms: Number(basePeakDelay.toFixed(2)),
      Heap_MB: baseFinalHeapMB,
    });

    // Release baseline document and clean heap before auditing RAAP
    baseDoc = [];
    await resetHeapBetweenModes();

    // --- 2. RAAP-Enabled Periodic Audit ---
    const raapClock: VectorClock = {
      'peer-1': 0,
      'peer-2': 0,
      'peer-3': 0,
      'peer-4': 0,
      'peer-5': 0,
    };
    const raapInit = createWorkingDocument(initialDocSize, raapClock, activePeers);
    let raapDoc = raapInit.doc;
    let raapOrigin = raapInit.lastOriginId;
    const raapTotals: number[] = [];

    await flushObserverTick();
    minorGcCount = 0;
    majorGcCount = 0;
    let raapCumulativeGcMs = 0;

    for (let cycle = 1; cycle <= totalCycles; cycle++) {
      currentGcPauseMs = 0;
      // Because RAAP purges all deleted tombstones every cycle, active items always start at index 0
      const churn = applyEditChurnCycle(
        raapDoc,
        opsPerCycle,
        raapClock,
        activePeers,
        raapOrigin,
        0
      );
      raapOrigin = churn.lastOriginId;

      const filterStart = performance.now();
      const pruneRes = executeRAAPPruning(raapDoc, raapClock, activePeers);
      raapDoc = pruneRes.prunedDoc;
      const filterMs = performance.now() - filterStart;

      await flushObserverTick();
      const gcMs = currentGcPauseMs;
      raapCumulativeGcMs += gcMs;

      expect(pruneRes.success).toBe(true);
      expect(pruneRes.prunedCount).toBe(opsPerCycle / 2);
      expect(raapDoc.length).toBe(initialDocSize);

      const totalDelayMs = Number((filterMs + gcMs).toFixed(2));
      raapTotals.push(totalDelayMs);

      if (checkpoints.has(cycle)) {
        periodicAuditTable.push({
          Cycle: cycle,
          Ops: cycle * opsPerCycle,
          Base_Total_ms: baseTotals[cycle - 1],
          RAAP_Filter_ms: Number(filterMs.toFixed(2)),
          RAAP_GC_ms: Number(gcMs.toFixed(2)),
          RAAP_Total_ms: totalDelayMs,
          Status: 'PASS',
        });
      }
    }

    gcObserver.disconnect();

    const raapMeanDelay = raapTotals.reduce((a, b) => a + b, 0) / totalCycles;
    const raapPeakDelay = Math.max(...raapTotals);
    const raapFinalHeapMB = Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2));

    gcSummaryTable.push({
      Mode: 'RAAP-Enabled',
      Minor_GC: minorGcCount,
      Major_GC: majorGcCount,
      Total_GC_ms: Number(raapCumulativeGcMs.toFixed(2)),
      Mean_Delay_ms: Number(raapMeanDelay.toFixed(2)),
      Peak_Delay_ms: Number(raapPeakDelay.toFixed(2)),
      Heap_MB: raapFinalHeapMB,
    });

    // Assert mean localized delay remains within 60 FPS frame budget (< 16.67 ms)
    expect(raapMeanDelay).toBeLessThan(16.67);
  }, 45000);

  afterAll(() => {
    console.log('\n--- Periodic Latency Auditing Checkpoints (1,000,000 Ops) ---');
    console.table(periodicAuditTable);
    console.log('\n--- Aggregate V8 GC & Pause Overhead Summary (50 Cycles) ---');
    console.table(gcSummaryTable);
  });
});