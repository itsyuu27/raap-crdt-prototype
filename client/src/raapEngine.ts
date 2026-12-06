// client/src/raapEngine.ts
import { CRDTDocument, VectorClock } from './types';
import { evaluateVisibleText } from './crdtEngine';

export interface RAAPConfig {
  opCounterThreshold: number; // 15 operations per paper spec
  memoryThresholdPercent: number; // 40% RAM trigger threshold per paper spec
  containerBudgetMB: number; // Allocated memory budget (M_budget)
}

export const DEFAULT_RAAP_CONFIG: RAAPConfig = {
  opCounterThreshold: 15,
  memoryThresholdPercent: 40,
  containerBudgetMB: 128, // Updated to match 128MB Docker container allocation
};

export interface MemoryTelemetry {
  usedMB: number;
  limitMB: number;
  usagePercent: number;
}

/**
 * Calculates live memory pressure relative to the allocated node budget
 */
export const getLiveMemoryTelemetry = (): MemoryTelemetry => {
  const budgetMB = DEFAULT_RAAP_CONFIG.containerBudgetMB;

  if (typeof window !== 'undefined' && 'performance' in window && 'memory' in (window.performance as any)) {
    const memory = (window.performance as any).memory;
    const usedMB = Math.round((memory.usedJSHeapSize / (1024 * 1024)) * 10) / 10;
    
    // Evaluate U_RAM against the designated container allocation
    const usagePercent = Math.min(100, Math.round((usedMB / budgetMB) * 100));  
      
      return { usedMB, limitMB: budgetMB, usagePercent};
  }
  
  return { usedMB: 15, limitMB: budgetMB, usagePercent: Math.round((15 / budgetMB) * 100) };
};

export const executeRAAPPruning = (
  doc: CRDTDocument,
  vectorClock: VectorClock,
  activePeers: string[]
): {
  prunedDoc: CRDTDocument;
  prunedCount: number;
  success: boolean;
  prunedIds: string[]; // <-- NEW RETURN TYPE
} => {
  const visibleBefore = evaluateVisibleText(doc);
  let minSafeClock = Infinity;
  
  if (activePeers.length === 0) {
    minSafeClock = 0; 
  } else {
    activePeers.forEach(peerId => {
      const peerClock = vectorClock[peerId] || 0;
      if (peerClock < minSafeClock) {
        minSafeClock = peerClock;
      }
    });
  }
  
  const prunedIds: string[] = []; // <-- TRACK IDs HERE

  const prunedDoc = doc.filter((charObj) => {
    if (charObj.state === 'active') return true;
    
    const isSafeToPurge = charObj.logicalClock <= minSafeClock;
    
    if (isSafeToPurge) {
      prunedIds.push(charObj.id); // <-- CAPTURE PURGED ID
      return false; // Remove from doc
    }
    
    return true; 
  });

  const prunedCount = doc.length - prunedDoc.length;
  const visibleAfter = evaluateVisibleText(prunedDoc);

  if (visibleBefore !== visibleAfter) {
    console.error("Invariant Violation: Visible text altered during pruning!");
    return { prunedDoc: doc, prunedCount: 0, success: false, prunedIds: [] };
  }

  return { prunedDoc, prunedCount, success: true, prunedIds };
};