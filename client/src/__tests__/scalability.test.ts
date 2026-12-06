import { createCRDTChar, evaluateVisibleText, mergeCRDTDoc } from '../crdtEngine';
import { executeRAAPPruning } from '../raapEngine';
import { CRDTChar, CRDTDocument, VectorClock } from '../types';
import { describe, it, expect, afterAll } from '@jest/globals';

interface PeerScalingRecord {
  activePeers: number;
  docObjects: number;
  vcSizeBytes: number;
  pruneSweepMs: number;
  concurrentMergeMs: number;
  status: 'PASS' | 'FAIL';
}

interface WorkloadScalingRecord {
  totalOps: number;
  baselineObjects: number;
  raapObjects: number;
  baselineEvalMs: number;
  raapPruneMs: number;
  raapEvalMs: number;
  status: 'PASS' | 'FAIL';
}

const peerScalingMatrix: PeerScalingRecord[] = [];
const workloadScalingMatrix: WorkloadScalingRecord[] = [];

/**
 * Generates a realistic multi-peer CRDT document with 50% active characters
 * and 50% deleted tombstones, along with a synchronized cluster vector clock.
 */
const buildClusterWorkload = (totalOps: number, peerCount: number) => {
  const doc: CRDTDocument = [];
  const activePeers: string[] = [];
  const vectorClock: VectorClock = {};

  for (let p = 1; p <= peerCount; p++) {
    const peerId = `peer-${p}`;
    activePeers.push(peerId);
    vectorClock[peerId] = 0;
  }

  let prevId: string | null = null;
  for (let i = 1; i <= totalOps; i++) {
    const peerIndex = (i - 1) % peerCount;
    const peerId = activePeers[peerIndex];
    const nextClock = vectorClock[peerId] + 1;
    vectorClock[peerId] = nextClock;

    const isDeleted = i % 2 === 0;
    const node: CRDTChar = {
      ...createCRDTChar(isDeleted ? 'x' : 'a', peerId, nextClock, prevId),
      state: isDeleted ? 'deleted' : 'active',
    };
    doc.push(node);
    prevId = node.id;
  }

  return { doc, vectorClock, activePeers };
};

describe('RAAP Scalability Evaluation: Multi-Peer & High-Volume Workload Scaling', () => {

  it('SCAL-01: Scales horizontally across 2 to 100 concurrent active peers', () => {
    const peerTiers = [2, 5, 10, 25, 50, 100];
    const fixedWorkload = 50000;

    for (const peerCount of peerTiers) {
      const { doc, vectorClock, activePeers } = buildClusterWorkload(fixedWorkload, peerCount);

      // 1. Measure O(P + M) RAAP causal horizon calculation and pruning sweep
      const pruneStart = performance.now();
      const pruneRes = executeRAAPPruning(doc, vectorClock, activePeers);
      const pruneSweepMs = Number((performance.now() - pruneStart).toFixed(2));

      expect(pruneRes.success).toBe(true);
      expect(pruneRes.prunedCount).toBe(fixedWorkload / 2);

      // 2. Build a concurrent delta burst with 1 simultaneous edit per active peer
      const concurrentDeltas: CRDTDocument = activePeers.map((peerId) =>
        createCRDTChar('Z', peerId, vectorClock[peerId] + 1, null)
      );

      // 3. Measure multi-peer concurrent merge latency
      const mergeStart = performance.now();
      const mergedDoc = mergeCRDTDoc(pruneRes.prunedDoc, concurrentDeltas);
      const concurrentMergeMs = Number((performance.now() - mergeStart).toFixed(2));

      expect(mergedDoc.length).toBe(pruneRes.prunedDoc.length + peerCount);

      const vcSizeBytes = new TextEncoder().encode(JSON.stringify(vectorClock)).length;

      peerScalingMatrix.push({
        activePeers: peerCount,
        docObjects: fixedWorkload,
        vcSizeBytes,
        pruneSweepMs,
        concurrentMergeMs,
        status: 'PASS',
      });
    }
  }, 15000);

  it('SCAL-02: Scales vertically from 10,000 to 500,000 cumulative operations (Baseline vs. RAAP)', () => {
    const workloadTiers = [10000, 50000, 100000, 250000, 500000];
    const clusterSize = 10;

    for (const totalOps of workloadTiers) {
      const { doc, vectorClock, activePeers } = buildClusterWorkload(totalOps, clusterSize);

      // Baseline (Unpruned): Evaluate visible text across all active + tombstone objects
      const baseEvalStart = performance.now();
      const baseVisible = evaluateVisibleText(doc);
      const baselineEvalMs = Number((performance.now() - baseEvalStart).toFixed(2));

      // RAAP-Enabled: Execute compaction sweep and evaluate visible text on compacted state
      const raapPruneStart = performance.now();
      const pruneRes = executeRAAPPruning(doc, vectorClock, activePeers);
      const raapPruneMs = Number((performance.now() - raapPruneStart).toFixed(2));

      const raapEvalStart = performance.now();
      const raapVisible = evaluateVisibleText(pruneRes.prunedDoc);
      const raapEvalMs = Number((performance.now() - raapEvalStart).toFixed(2));

      expect(pruneRes.success).toBe(true);
      expect(raapVisible).toBe(baseVisible);
      expect(pruneRes.prunedDoc.length).toBe(totalOps / 2);

      workloadScalingMatrix.push({
        totalOps,
        baselineObjects: doc.length,
        raapObjects: pruneRes.prunedDoc.length,
        baselineEvalMs,
        raapPruneMs,
        raapEvalMs,
        status: 'PASS',
      });
    }
  }, 20000);

  afterAll(() => {
    console.log('\n--- Horizontal Peer Scaling (50,000 Ops) ---');
    console.table(peerScalingMatrix);
    console.log('\n--- Vertical Workload Scaling (10 Peers) ---');
    console.table(workloadScalingMatrix);
  });
});